/**
 * Sanitize PowerSync client uploads for email_threads / email_thread_comments.
 * Replication / REST leader-first payloads must NOT go through this — they need
 * full server-owned fields (inbox_id, last_processed_*, message_parties, …).
 */

import type { PowerSyncOp } from "../../lib/sync-constants.js";

/** Client-writable email_threads columns (snake_case as uploaded by PowerSync). */
export const EMAIL_THREAD_CLIENT_WRITABLE_KEYS = [
  "status",
  "priority",
  "due_date",
  "assignee_id",
  "project_id",
  "contact_id",
  "organization_id",
  "label_ids",
  "related_contact_ids",
] as const;

const EMAIL_THREAD_CLIENT_WRITABLE = new Set<string>([
  ...EMAIL_THREAD_CLIENT_WRITABLE_KEYS,
  // camelCase variants if a client ever sends them
  "dueDate",
  "assigneeId",
  "projectId",
  "contactId",
  "organizationId",
  "labelIds",
  "relatedContactIds",
]);

export type PowerSyncBatchEntry = {
  table: string;
  op: PowerSyncOp;
  id: string;
  data?: Record<string, unknown>;
};

export type SanitizePowerSyncEmailResult =
  | { ok: true; entry: PowerSyncBatchEntry }
  | { ok: false; skipReason: string };

/**
 * Client may edit/delete only their own user notes (never agent notes).
 * When `authorUserId` is set, it must match the acting user.
 * Legacy rows without `authorUserId` still require `author=user`.
 */
export function emailThreadCommentClientMutationAllowed(input: {
  author: string | null | undefined;
  authorUserId?: string | null | undefined;
  actingUserId?: string | null | undefined;
}): boolean {
  if (input.author === "agent") return false;
  if (input.author !== "user" && input.author != null) return false;
  const acting = input.actingUserId?.trim() || "";
  if (!acting) return false;
  const owner = input.authorUserId?.trim() || "";
  if (owner) return owner === acting;
  // Legacy pre-OS-210 rows: allow any authenticated workspace user.
  return true;
}

/**
 * Strip server-owned fields; reject client thread inserts/deletes.
 * Comments: keep body (+ email_thread_id for create); force author=user on insert.
 * inbox_updated_at: only clear-to-null (or acknowledge_inbox_update=true).
 * author_user_id is never client-writable (server-stamped).
 */
export function sanitizePowerSyncEmailUpload(
  entry: PowerSyncBatchEntry,
): SanitizePowerSyncEmailResult {
  if (entry.table === "email_threads") {
    if (entry.op === "DELETE") {
      return { ok: false, skipReason: "EMAIL_THREAD_CLIENT_DELETE_FORBIDDEN" };
    }
    const raw = entry.data ?? {};
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (EMAIL_THREAD_CLIENT_WRITABLE.has(key)) {
        data[key] = value;
      }
    }

    // Safe clear of the Updated marker only — never set an arbitrary timestamp.
    const ack =
      raw.acknowledge_inbox_update === true ||
      raw.acknowledge_inbox_update === 1 ||
      raw.acknowledgeInboxUpdate === true ||
      raw.acknowledgeInboxUpdate === 1;
    const inboxUpdatedRaw =
      raw.inbox_updated_at !== undefined
        ? raw.inbox_updated_at
        : raw.inboxUpdatedAt;
    if (ack || inboxUpdatedRaw === null) {
      data.inbox_updated_at = null;
      data.acknowledge_inbox_update = true;
    } else if (inboxUpdatedRaw !== undefined) {
      return {
        ok: false,
        skipReason: "EMAIL_THREAD_INBOX_UPDATED_SET_FORBIDDEN",
      };
    }

    // Never allow client PUT to invent a thread — treat as PATCH of metadata.
    return {
      ok: true,
      entry: {
        table: entry.table,
        op: "PATCH",
        id: entry.id,
        data,
      },
    };
  }

  if (entry.table === "email_thread_comments") {
    if (entry.op === "DELETE") {
      return { ok: true, entry };
    }
    const raw = entry.data ?? {};
    const data: Record<string, unknown> = {};
    if (typeof raw.body === "string") data.body = raw.body;
    if (typeof raw.email_thread_id === "string") {
      data.email_thread_id = raw.email_thread_id;
    } else if (typeof raw.emailThreadId === "string") {
      data.email_thread_id = raw.emailThreadId;
    }
    // Soft-delete via deleted_at is allowed; other server fields stay stripped.
    if (raw.deleted_at === null || typeof raw.deleted_at === "string") {
      data.deleted_at = raw.deleted_at;
    } else if (raw.deletedAt === null || typeof raw.deletedAt === "string") {
      data.deleted_at = raw.deletedAt;
    }
    // Author / author_user_id are server-derived — never trust the client.
    data.author = "user";
    return {
      ok: true,
      entry: {
        table: entry.table,
        op: entry.op === "PUT" ? "PUT" : "PATCH",
        id: entry.id,
        data,
      },
    };
  }

  return { ok: true, entry };
}
