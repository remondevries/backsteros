/**
 * Who may bind keys to Remon's contact or mutate his session key rows (OS-214).
 */

import { and, eq, isNull } from "drizzle-orm";

import { db } from "../db/index.js";
import { contacts, users, workspaces } from "../db/schema.js";
import { isRemonSessionApiKey } from "./acting-user.js";
import { isWorkspaceOwnerUserId } from "./workspace-owner.js";
import type { AuthContext } from "../middleware/auth.js";
import { apiKeyContactIsWorkspaceOwner } from "../services/api-keys.js";

function normalizeEmail(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase() ?? "";
  return trimmed || null;
}

/** Caller fields the Remon checks read (also built for cloud key-admin forwards). */
export type RemonOwnerCheckAuth = Pick<
  AuthContext,
  "kind" | "userId" | "workspaceId" | "apiKeyId"
> & {
  apiKeyName?: string | null;
  contactId?: string | null;
};

/** True when the caller is Remon (local shell owner, session key, or owner-contact Access). */
export async function isRemonOwnerSession(
  auth: RemonOwnerCheckAuth,
): Promise<boolean> {
  if (auth.kind === "local_shell") {
    return isWorkspaceOwnerUserId(auth.workspaceId, auth.userId);
  }
  if (auth.kind !== "api_key" || !auth.apiKeyId) return false;
  if (
    isRemonSessionApiKey({
      apiKeyId: auth.apiKeyId,
      apiKeyName: auth.apiKeyName ?? null,
    })
  ) {
    return true;
  }
  return apiKeyContactIsWorkspaceOwner({ ...auth, contactId: auth.contactId ?? null });
}

/** Contact id for the workspace owner's personal contact (email match), if any. */
export async function workspaceOwnerContactId(
  workspaceId: string,
): Promise<string | null> {
  const matches = await db
    .select({
      contactId: contacts.id,
      contactEmail: contacts.email,
      ownerEmail: users.email,
    })
    .from(workspaces)
    .innerJoin(users, eq(users.id, workspaces.ownerUserId))
    .innerJoin(
      contacts,
      and(
        eq(contacts.workspaceId, workspaces.id),
        isNull(contacts.deletedAt),
      ),
    )
    .where(eq(workspaces.id, workspaceId));

  for (const match of matches) {
    const ownerEmail = normalizeEmail(match.ownerEmail);
    const contactEmail = normalizeEmail(match.contactEmail);
    if (ownerEmail && contactEmail && ownerEmail === contactEmail) {
      return match.contactId;
    }
  }
  return null;
}

/**
 * Binding a key to Remon's own contact would let that key act as Remon, so
 * only Remon's own sessions may do it — even callers that may otherwise set
 * contacts (owner Access keys). Run alongside `assertMaySetApiKeyContactBinding`.
 */
/**
 * True when this contact carries the workspace owner's email. Any such
 * contact counts (duplicates included), not just the first match.
 */
export async function isWorkspaceOwnerContact(
  workspaceId: string,
  contactId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ contactEmail: contacts.email, ownerEmail: users.email })
    .from(contacts)
    .innerJoin(workspaces, eq(workspaces.id, contacts.workspaceId))
    .innerJoin(users, eq(users.id, workspaces.ownerUserId))
    .where(and(eq(contacts.id, contactId), eq(contacts.workspaceId, workspaceId)))
    .limit(1);
  const ownerEmail = normalizeEmail(row?.ownerEmail);
  return Boolean(ownerEmail) && ownerEmail === normalizeEmail(row?.contactEmail);
}

export async function assertMayBindOwnerContact(input: {
  auth: RemonOwnerCheckAuth;
  contactId: string | null | undefined;
}): Promise<void> {
  const contactId = input.contactId?.trim() || "";
  if (!contactId) return;
  if (!(await isWorkspaceOwnerContact(input.auth.workspaceId, contactId))) return;
  if (await isRemonOwnerSession(input.auth)) return;
  throw Object.assign(new Error("OWNER_CONTACT_BIND_FORBIDDEN"), {
    status: 403,
    code: "forbidden",
  });
}

export async function assertMayMutateRemonSessionKey(input: {
  auth: AuthContext;
  apiKeyId: string;
}): Promise<void> {
  if (
    !isRemonSessionApiKey({
      apiKeyId: input.apiKeyId,
      apiKeyName: null,
    })
  ) {
    return;
  }
  if (await isRemonOwnerSession(input.auth)) return;
  throw Object.assign(new Error("REMON_SESSION_KEY_FORBIDDEN"), {
    status: 403,
    code: "forbidden",
  });
}

/**
 * Agent identity / webhook fields — owner session only. Blocks settings:write
 * Access keys (BacksterDEV / FoodOS) from re-pointing agents or hijacking
 * BacksterChat webhooks. Harmless fields (name, role, enabled, sortOrder) stay
 * writable with settings:write.
 */
export function agentInputTouchesIdentityFields(input: {
  apiKeyId?: unknown;
  contactId?: unknown;
  grokbotAgentId?: unknown;
  webhookUrl?: unknown;
  webhookSecret?: unknown;
}): boolean {
  return (
    "apiKeyId" in input ||
    "contactId" in input ||
    "grokbotAgentId" in input ||
    "webhookUrl" in input ||
    "webhookSecret" in input
  );
}

export async function assertMayLinkAgentIdentity(input: {
  auth: AuthContext;
}): Promise<void> {
  if (await isRemonOwnerSession(input.auth)) return;
  throw Object.assign(new Error("AGENT_IDENTITY_LINK_FORBIDDEN"), {
    status: 403,
    code: "forbidden",
  });
}
