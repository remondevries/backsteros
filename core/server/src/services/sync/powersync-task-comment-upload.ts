/**
 * Sanitize PowerSync client uploads for task_comments (OS-211 / OS-214).
 * Replication / REST leader-first payloads must NOT go through this — they need
 * server-owned author/timestamps for email import and peer apply.
 */

import type { PowerSyncBatchEntry } from "./powersync-email-upload.js";

export type SanitizePowerSyncTaskCommentResult =
  | { ok: true; entry: PowerSyncBatchEntry }
  | { ok: false; skipReason: string };

/** Client-writable task_comments fields (snake + camel). */
export const TASK_COMMENT_CLIENT_WRITABLE_KEYS = [
  "body",
  "task_id",
  "taskId",
  "parent_comment_id",
  "parentCommentId",
  "visibility",
  "author_side",
  "authorSide",
  // Resolve intent only — never a client-chosen timestamp.
  "resolved",
  "deleted_at",
  "deletedAt",
] as const;

const TASK_COMMENT_CLIENT_WRITABLE = new Set<string>(
  TASK_COMMENT_CLIENT_WRITABLE_KEYS,
);

/**
 * Client may edit/delete only comments they own (author_user_id match).
 * Contact-authored rows (null author_user_id) may be mutated by the matching
 * contact-bound key. Workspace owner may moderate any comment (OS-214).
 * Rows with no author at all are not client-mutable unless owner override.
 */
export function taskCommentClientMutationAllowed(input: {
  authorUserId?: string | null | undefined;
  authorContactId?: string | null | undefined;
  actingUserId?: string | null | undefined;
  actingContactId?: string | null | undefined;
  /** Workspace owner / admin — may moderate any comment. */
  actingIsWorkspaceOwner?: boolean | null | undefined;
}): boolean {
  if (input.actingIsWorkspaceOwner) return true;

  const actingUser = input.actingUserId?.trim() || "";
  const ownerUser = input.authorUserId?.trim() || "";
  if (ownerUser) {
    return Boolean(actingUser) && ownerUser === actingUser;
  }
  const actingContact = input.actingContactId?.trim() || "";
  const ownerContact = input.authorContactId?.trim() || "";
  if (ownerContact) {
    return Boolean(actingContact) && ownerContact === actingContact;
  }
  return false;
}

function resolveIntentFromRaw(
  raw: Record<string, unknown>,
): boolean | undefined {
  if (raw.resolved === true || raw.resolved === 1 || raw.resolved === "true") {
    return true;
  }
  if (
    raw.resolved === false ||
    raw.resolved === 0 ||
    raw.resolved === "false"
  ) {
    return false;
  }
  // Client schema / sync-config expose resolved_at, not a `resolved` column.
  // Treat absolute resolved_at as resolve/unresolve intent; server stamps time.
  if (raw.resolved_at !== undefined || raw.resolvedAt !== undefined) {
    const value =
      raw.resolved_at !== undefined ? raw.resolved_at : raw.resolvedAt;
    return value != null && value !== "";
  }
  return undefined;
}

/**
 * Strip server-owned author / timestamp / import fields from client uploads.
 * Keep body, task link, parent, visibility, authorSide, and resolve intent.
 * `resolved_at` from SQLite mirrors becomes boolean `resolved` (OS-214).
 */
export function sanitizePowerSyncTaskCommentUpload(
  entry: PowerSyncBatchEntry,
): SanitizePowerSyncTaskCommentResult {
  if (entry.table !== "task_comments") {
    return { ok: true, entry };
  }

  if (entry.op === "DELETE") {
    return { ok: true, entry };
  }

  const raw = entry.data ?? {};
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!TASK_COMMENT_CLIENT_WRITABLE.has(key)) continue;
    data[key] = value;
  }

  const resolvedIntent = resolveIntentFromRaw(raw);
  if (resolvedIntent === undefined) {
    delete data.resolved;
  } else {
    data.resolved = resolvedIntent;
  }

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
