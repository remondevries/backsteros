/**
 * Portal comment authorship (OS-214 follow-up).
 *
 * Portal-scoped keys have no contactId and get a synthetic acting user. Client
 * comments must be stamped with the real client contact — only when that
 * contact belongs to the task/ticket's client organisation (project organisation
 * and/or relatedOrganisationIds / related contacts) and is not Remon, the
 * workspace owner contact, or an agent-linked contact.
 */

import { and, eq, isNull } from "drizzle-orm";
import { isPortalRestrictedApiKeyScopes } from "@backsteros/contracts";

import { db } from "../db/index.js";
import { agents, apiKeys, contacts, projects, tasks } from "../db/schema.js";
import type { AuthContext } from "../middleware/auth.js";
import {
  isRemonOwnerSession,
  workspaceOwnerContactId,
} from "./remon-owner-session.js";
import type { TaskWriteActor } from "./write-actor.js";

export type PortalAuthorResult =
  | { ok: true; contactId: string }
  | { ok: false; status: 403; error: string };

function normalizeOrgIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean);
}

function normalizeContactIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean);
}

/** True when the contact is linked as an agent persona or agent API key. */
export async function contactIsAgentLinked(
  workspaceId: string,
  contactId: string,
): Promise<boolean> {
  const [agentRow] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(eq(agents.workspaceId, workspaceId), eq(agents.contactId, contactId)),
    )
    .limit(1);
  if (agentRow) return true;

  const [keyRow] = await db
    .select({ id: apiKeys.id })
    .from(apiKeys)
    .where(
      and(
        eq(apiKeys.workspaceId, workspaceId),
        eq(apiKeys.contactId, contactId),
        isNull(apiKeys.revokedAt),
      ),
    )
    .limit(1);
  return Boolean(keyRow);
}

/**
 * Validate a portal-claimed author contact against the task/ticket.
 * Non-portal callers should not use this for overrides (callers gate first).
 */
export async function assertPortalAuthorContactAllowed(input: {
  workspaceId: string;
  taskId: string;
  authorContactId: string;
}): Promise<PortalAuthorResult> {
  const contactId = input.authorContactId.trim();
  if (!contactId) {
    return { ok: false, status: 403, error: "authorContactId required" };
  }

  const [task] = await db
    .select({
      id: tasks.id,
      contactId: tasks.contactId,
      relatedContactIds: tasks.relatedContactIds,
      relatedOrganizationIds: tasks.relatedOrganizationIds,
      projectOrganizationId: projects.organizationId,
    })
    .from(tasks)
    .leftJoin(
      projects,
      and(
        eq(projects.id, tasks.projectId),
        eq(projects.workspaceId, input.workspaceId),
      ),
    )
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.workspaceId, input.workspaceId)),
    )
    .limit(1);
  if (!task) {
    return { ok: false, status: 403, error: "Task not found for author check" };
  }

  const [contact] = await db
    .select({
      id: contacts.id,
      organizationId: contacts.organizationId,
    })
    .from(contacts)
    .where(
      and(
        eq(contacts.id, contactId),
        eq(contacts.workspaceId, input.workspaceId),
        isNull(contacts.deletedAt),
      ),
    )
    .limit(1);
  if (!contact) {
    return { ok: false, status: 403, error: "Author contact not found" };
  }

  const ownerContactId = await workspaceOwnerContactId(input.workspaceId);
  if (ownerContactId && ownerContactId === contactId) {
    return {
      ok: false,
      status: 403,
      error: "Portal cannot attribute comments to the workspace owner contact",
    };
  }

  if (await contactIsAgentLinked(input.workspaceId, contactId)) {
    return {
      ok: false,
      status: 403,
      error: "Portal cannot attribute comments to an agent contact",
    };
  }

  // Match portal ACL: project organisation (codebase/client projects) plus
  // explicit related organisations (support tickets / cross-org links).
  const relatedOrgs = normalizeOrgIds(task.relatedOrganizationIds);
  const projectOrgId = task.projectOrganizationId?.trim() || "";
  if (projectOrgId && !relatedOrgs.includes(projectOrgId)) {
    relatedOrgs.push(projectOrgId);
  }
  const relatedContacts = normalizeContactIds(task.relatedContactIds);
  const taskContactId = task.contactId?.trim() || "";
  const orgMatch =
    Boolean(contact.organizationId?.trim()) &&
    relatedOrgs.includes(contact.organizationId!.trim());
  const contactMatch =
    (taskContactId && taskContactId === contactId) ||
    relatedContacts.includes(contactId);

  if (!orgMatch && !contactMatch) {
    return {
      ok: false,
      status: 403,
      error:
        "Author contact must belong to this task's client organisation or related contacts",
    };
  }

  return { ok: true, contactId };
}

/**
 * Resolve comment write actor: portal keys honour authorContactId before the
 * acting-user short-circuit; others keep acting-user / writeActorForComment.
 */
export async function resolveCommentWriteActor(input: {
  auth: AuthContext;
  taskId: string;
  activityActor?: "user" | "agent";
  authorContactId?: string | null;
}): Promise<
  | { ok: true; actor: TaskWriteActor }
  | { ok: false; status: 403; error: string }
> {
  const { auth } = input;
  const claimed = input.authorContactId?.trim() || "";
  const portal = isPortalRestrictedApiKeyScopes(auth.scopes);

  if (portal && claimed) {
    const allowed = await assertPortalAuthorContactAllowed({
      workspaceId: auth.workspaceId,
      taskId: input.taskId,
      authorContactId: claimed,
    });
    if (!allowed.ok) return allowed;
    return {
      ok: true,
      actor: {
        userId: null,
        contactId: allowed.contactId,
        kind: "contact",
      },
    };
  }

  // Firm / Remon session: may stamp Remon's own contact (never an arbitrary one).
  if (claimed && !portal) {
    const remonAuthor = await resolveRemonSessionAuthorContact({
      auth,
      claimedContactId: claimed,
    });
    if (remonAuthor) {
      if (!remonAuthor.ok) return remonAuthor;
      return {
        ok: true,
        actor: {
          userId: remonAuthor.userId,
          contactId: remonAuthor.contactId,
          kind: remonAuthor.userId ? "user" : "contact",
        },
      };
    }
    const keyContact = auth.contactId?.trim() || "";
    if (!keyContact || keyContact !== claimed) {
      return {
        ok: false,
        status: 403,
        error:
          "authorContactId is only allowed for portal keys, the key's own contact, or Remon's owner session naming Remon",
      };
    }
  }

  const { resolveActingUserId } = await import("./acting-user.js");
  const { writeActorForComment } = await import("./write-actor.js");
  const actingUserId = await resolveActingUserId(auth);
  // Bound-key stamping its own contact still goes through writeActorForComment.
  const ownContact =
    Boolean(claimed) &&
    Boolean(auth.contactId?.trim()) &&
    claimed === auth.contactId!.trim();
  if (actingUserId && !ownContact) {
    return {
      ok: true,
      actor: {
        userId: actingUserId,
        contactId: auth.contactId,
        kind: "user",
      },
    };
  }
  return {
    ok: true,
    actor: writeActorForComment(auth, {
      activityActor: input.activityActor,
      authorContactId: input.authorContactId,
    }),
  };
}

/**
 * Remon owner sessions (Firm / Macbook / shell) may claim Remon's contact only.
 * Returns null when the caller is not a Remon owner session (caller continues).
 */
export async function resolveRemonSessionAuthorContact(input: {
  auth: AuthContext;
  claimedContactId: string;
}): Promise<
  | null
  | { ok: true; contactId: string; userId: string | null }
  | { ok: false; status: 403; error: string }
> {
  if (!(await isRemonOwnerSession(input.auth))) return null;
  const claimed = input.claimedContactId.trim();
  const ownerContactId = await workspaceOwnerContactId(input.auth.workspaceId);
  if (!ownerContactId || ownerContactId !== claimed) {
    return {
      ok: false,
      status: 403,
      error: "Remon session may only set authorContactId to Remon's own contact",
    };
  }
  const { resolveActingUserId } = await import("./acting-user.js");
  const userId = await resolveActingUserId(input.auth);
  return { ok: true, contactId: ownerContactId, userId };
}

/**
 * Resolve a claimed authorContactId for ticket sync-emails (portal + Remon + own).
 */
export async function resolveSyncEmailsAuthorContactId(input: {
  auth: AuthContext;
  taskId: string;
  claimedContactId: string;
  fallbackContactId: string | null;
}): Promise<
  | { ok: true; contactId: string | null }
  | { ok: false; status: 403; error: string }
> {
  const claimed = input.claimedContactId.trim();
  if (!claimed) {
    return { ok: true, contactId: input.fallbackContactId };
  }
  const portal = isPortalRestrictedApiKeyScopes(input.auth.scopes);
  if (portal) {
    const allowed = await assertPortalAuthorContactAllowed({
      workspaceId: input.auth.workspaceId,
      taskId: input.taskId,
      authorContactId: claimed,
    });
    if (!allowed.ok) return allowed;
    return { ok: true, contactId: allowed.contactId };
  }
  const remonAuthor = await resolveRemonSessionAuthorContact({
    auth: input.auth,
    claimedContactId: claimed,
  });
  if (remonAuthor) {
    if (!remonAuthor.ok) return remonAuthor;
    return { ok: true, contactId: remonAuthor.contactId };
  }
  const keyContact = input.auth.contactId?.trim() || "";
  if (keyContact && keyContact === claimed) {
    return { ok: true, contactId: claimed };
  }
  return {
    ok: false,
    status: 403,
    error:
      "authorContactId is only allowed for portal keys, the key's own contact, or Remon's owner session naming Remon",
  };
}

/**
 * Contact id a portal key may use for edit/delete ownership of a comment.
 * Must match the comment's authorContactId and pass the same org rules.
 */
export async function resolvePortalMutationContactId(input: {
  auth: AuthContext;
  taskId: string;
  commentAuthorContactId: string | null | undefined;
  claimedContactId: string | null | undefined;
}): Promise<string | null> {
  if (!isPortalRestrictedApiKeyScopes(input.auth.scopes)) {
    return input.auth.contactId;
  }
  const claimed = input.claimedContactId?.trim() || "";
  const author = input.commentAuthorContactId?.trim() || "";
  if (!claimed || !author || claimed !== author) return null;
  const allowed = await assertPortalAuthorContactAllowed({
    workspaceId: input.auth.workspaceId,
    taskId: input.taskId,
    authorContactId: claimed,
  });
  return allowed.ok ? allowed.contactId : null;
}
