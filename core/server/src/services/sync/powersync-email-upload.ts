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
] as const;

const EMAIL_THREAD_CLIENT_WRITABLE = new Set<string>([
  ...EMAIL_THREAD_CLIENT_WRITABLE_KEYS,
  // camelCase variants if a client ever sends them
  "dueDate",
  "assigneeId",
  "projectId",
  "contactId",
  "organizationId",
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
 * Strip server-owned fields; reject client thread inserts/deletes.
 * Comments: keep body (+ email_thread_id for create); force author=user.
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
    // Author is server-derived for client uploads — never trust "agent".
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
