import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import { db } from "../../db/index.js";
import {
  agents,
  avatars,
  contacts,
  emailDraftSignOffs,
} from "../../db/schema.js";
import { AgentMailApiError } from "../../lib/agentmail-client.js";
import { getSecretRow, inboxContactsFromRow } from "./settings.js";

/**
 * Email footer (sign-off) choices per draft. A draft signs as its inbox owner
 * unless a team member / agent contact or "No footer" is chosen; the choice is
 * stored per draft in `email_draft_sign_offs`.
 */

/** Draft footer override: greeting + body only, no sign-off or avatar. */
export const EMAIL_SIGN_OFF_NONE = "none";
/** API alias for "clear the override" (same as `null`): sign as the inbox owner. */
export const EMAIL_SIGN_OFF_DEFAULT = "default";

export type EmailSignOffOption = {
  /** Contact id, or `"none"` for No footer. */
  id: string;
  name: string;
  /** `owner` = some inbox signs as this contact; `agent` = team agent persona. */
  kind: "owner" | "agent" | "none";
  hasAvatar: boolean;
};

/**
 * API input → stored override. `undefined` keeps the stored choice; `null`,
 * `""` and `"default"` clear it (inbox owner).
 */
export function normalizeSignOffIdInput(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed === EMAIL_SIGN_OFF_DEFAULT) return null;
  return trimmed;
}

/** Contact the inbox signs as by default (Settings → Integrations inbox contacts). */
export async function resolveInboxOwnerContactId(
  workspaceId: string,
  inboxId: string,
): Promise<string | null> {
  const row = await getSecretRow(workspaceId);
  return inboxContactsFromRow(row)[inboxId.trim()] ?? null;
}

/**
 * Everyone a draft may sign as: inbox owners (Remon, Eva, Sander, …), then
 * enabled agents with a CRM contact (Judith, Ralph, …), then No footer.
 */
export async function listEmailSignOffOptions(
  workspaceId: string,
  inboxId?: string | null,
): Promise<{ defaultId: string | null; options: EmailSignOffOption[] }> {
  const row = await getSecretRow(workspaceId);
  const inboxContacts = inboxContactsFromRow(row);
  const ownerIds = [...new Set(Object.values(inboxContacts))];
  const agentRows = await db
    .select({ contactId: agents.contactId, name: agents.name })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.enabled, true)))
    .orderBy(asc(agents.sortOrder), asc(agents.name));

  const ordered: Array<{ id: string; kind: "owner" | "agent"; fallbackName: string }> = [];
  const seen = new Set<string>();
  for (const id of ownerIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push({ id, kind: "owner", fallbackName: "" });
  }
  for (const agent of agentRows) {
    const id = agent.contactId?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ordered.push({ id, kind: "agent", fallbackName: agent.name });
  }

  const ids = ordered.map((entry) => entry.id);
  const [contactRows, avatarRows] = ids.length
    ? await Promise.all([
        db
          .select({ id: contacts.id, name: contacts.name })
          .from(contacts)
          .where(
            and(
              eq(contacts.workspaceId, workspaceId),
              inArray(contacts.id, ids),
              isNull(contacts.deletedAt),
            ),
          ),
        db
          .select({ entityId: avatars.entityId })
          .from(avatars)
          .where(
            and(
              eq(avatars.workspaceId, workspaceId),
              eq(avatars.entityType, "contact"),
              inArray(avatars.entityId, ids),
            ),
          ),
      ])
    : [[], []];
  const names = new Map(contactRows.map((contact) => [contact.id, contact.name]));
  const withAvatar = new Set(avatarRows.map((avatar) => avatar.entityId));

  const options: EmailSignOffOption[] = [];
  for (const entry of ordered) {
    const name = names.get(entry.id)?.trim() || entry.fallbackName.trim();
    // Deleted contacts drop out; an agent without a live contact can't sign.
    if (!names.has(entry.id) || !name) continue;
    options.push({
      id: entry.id,
      name,
      kind: entry.kind,
      hasAvatar: withAvatar.has(entry.id),
    });
  }
  options.push({
    id: EMAIL_SIGN_OFF_NONE,
    name: "No footer",
    kind: "none",
    hasAvatar: false,
  });

  const defaultId = inboxId ? (inboxContacts[inboxId.trim()] ?? null) : null;
  return { defaultId, options };
}

/** Reject ids that are not a selectable sign-off (typos, other contacts). */
export async function assertSelectableSignOffId(
  workspaceId: string,
  signOffId: string | null,
): Promise<void> {
  if (signOffId === null || signOffId === EMAIL_SIGN_OFF_NONE) return;
  const { options } = await listEmailSignOffOptions(workspaceId);
  if (!options.some((option) => option.id === signOffId)) {
    throw new AgentMailApiError(
      400,
      "",
      `Unknown signOffId "${signOffId}". Use a team member contact id from GET /api/v1/email/sign-offs, "none", or "default".`,
    );
  }
}

export async function loadDraftSignOff(
  workspaceId: string,
  draftId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ signOffId: emailDraftSignOffs.signOffId })
    .from(emailDraftSignOffs)
    .where(
      and(
        eq(emailDraftSignOffs.workspaceId, workspaceId),
        eq(emailDraftSignOffs.draftId, draftId),
      ),
    )
    .limit(1);
  return row?.signOffId ?? null;
}

/** `null` removes the override (draft signs as the inbox owner again). */
export async function saveDraftSignOff(
  workspaceId: string,
  inboxId: string,
  draftId: string,
  signOffId: string | null,
): Promise<void> {
  if (signOffId === null) {
    await db
      .delete(emailDraftSignOffs)
      .where(
        and(
          eq(emailDraftSignOffs.workspaceId, workspaceId),
          eq(emailDraftSignOffs.draftId, draftId),
        ),
      );
    return;
  }
  await db
    .insert(emailDraftSignOffs)
    .values({ workspaceId, inboxId, draftId, signOffId })
    .onConflictDoUpdate({
      target: [emailDraftSignOffs.workspaceId, emailDraftSignOffs.draftId],
      set: { inboxId, signOffId, updatedAt: new Date() },
    });
}
