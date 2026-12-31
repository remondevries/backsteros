import { sqlClient } from "../../db/index.js";
import { getCoreReplicationConfig } from "./config.js";
import { getTableSpec, type KnownTable } from "./tables.js";

/**
 * SC-142: table reconcile copies rows that are missing on one side from the
 * other side. Hard deletes are not carried by table replication, so a row that
 * was deleted on one core (while the other core had not yet applied the delete)
 * could be copied back. Before copying a missing row, check the cloud leader's
 * ordered sync_events: if the latest event for that entity is a delete and the
 * surviving row was not written after that delete, the row is deleted and must
 * not be copied. A legitimately recreated row (same deterministic id) has a
 * newer timestamp than the delete and still copies.
 */

/** Replicated table -> sync_events entity name, for tables keyed by a single id. */
const TABLE_SYNC_ENTITY: Partial<Record<KnownTable, string>> = {
  areas: "area",
  organizations: "organization",
  contacts: "contact",
  contact_relationships: "contact_relationship",
  crm_relationship_labels: "crm_relationship_label",
  crm_groups: "crm_group",
  crm_group_members: "crm_group_member",
  crm_activities: "crm_activity",
  projects: "project",
  project_updates: "project_update",
  habits: "habit",
  bank_accounts: "bank_account",
  financial_categories: "financial_category",
  financial_goals: "financial_goal",
  financial_recurrings: "financial_recurring",
  cashflow_planner_entries: "cashflow_planner_entry",
  tasks: "task",
  task_labels: "task_label",
  documents: "document",
  document_activities: "document_activity",
  document_versions: "document_version",
  pdf_export_brands: "pdf_export_brand",
  letters: "letter",
  meetings: "meeting",
  avatars: "avatar",
  mentions: "mention",
  email_threads: "email_thread",
  email_thread_comments: "email_thread_comment",
  task_comments: "task_comment",
  task_activities: "task_activity",
  time_entries: "time_entry",
  recurring_tasks: "recurring_task",
  financial_transactions: "financial_transaction",
  client_estimates: "client_estimate",
  document_property_types: "document_property_type",
  chat_conversations: "chat_conversation",
  chat_messages: "chat_message",
};

export function syncEntityForTable(table: string): string | null {
  const spec = getTableSpec(table as KnownTable);
  if (!spec || spec.pk.length !== 1 || spec.pk[0] !== "id") return null;
  return TABLE_SYNC_ENTITY[table as KnownTable] ?? null;
}

export type LatestSyncEvent = {
  entityId: string;
  operation: string;
  /** sync_events.created_at, ISO. */
  createdAt: string;
  softDelete: boolean;
};

export type ReconcileCandidateRow = {
  key: string;
  /** Row timestamp (updated_at, or created_at for tables ordered by it), ISO. */
  rowTime: string | null;
  /** Soft-deleted rows are tombstones that must keep syncing. */
  softDeleted: boolean;
};

function ms(value: string | null | undefined): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Pure decision: true when the surviving copy of a missing row is a deleted
 * stub and must not be copied to the side where it is missing.
 */
export function isDeletedStub(
  row: ReconcileCandidateRow,
  latest: LatestSyncEvent | undefined,
): boolean {
  if (!latest) return false;
  if (row.softDeleted) return false;
  const isDelete = latest.operation === "delete" || latest.softDelete;
  if (!isDelete) return false;
  const deletedAt = ms(latest.createdAt);
  const rowTime = ms(row.rowTime);
  if (deletedAt === null || rowTime === null) return false;
  return deletedAt >= rowTime;
}

export async function loadLatestSyncEventsFromLeaderDb(
  entity: string,
  ids: string[],
): Promise<LatestSyncEvent[]> {
  if (ids.length === 0) return [];
  const rows = (await sqlClient.unsafe(
    `SELECT DISTINCT ON (entity_id) entity_id, operation, created_at,
            (payload->>'deleted_at') AS payload_deleted_at
       FROM sync_events
      WHERE entity = $1 AND entity_id = ANY($2::text[])
      ORDER BY entity_id, cursor DESC`,
    [entity, ids] as never[],
  )) as Array<{
    entity_id: string;
    operation: string;
    created_at: Date | string;
    payload_deleted_at: string | null;
  }>;
  return rows.map((row) => ({
    entityId: row.entity_id,
    operation: row.operation,
    createdAt: new Date(row.created_at).toISOString(),
    softDelete:
      row.payload_deleted_at != null && row.payload_deleted_at !== "",
  }));
}

async function fetchLatestSyncEventsFromLeader(
  entity: string,
  ids: string[],
): Promise<LatestSyncEvent[]> {
  const config = getCoreReplicationConfig();
  if (!config) throw new Error("CORE_REPLICATION_NOT_CONFIGURED");
  if (config.role === "cloud") {
    return loadLatestSyncEventsFromLeaderDb(entity, ids);
  }
  // Local Core keeps only a partial sync_events history; the cloud leader is
  // authoritative for ordered delete events.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(
      `${config.peerUrl}/internal/core-replication/latest-sync-events`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ entity, ids }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      throw new Error(`leader latest-sync-events failed (${response.status})`);
    }
    const payload = (await response.json()) as { events?: LatestSyncEvent[] };
    return payload.events ?? [];
  } finally {
    clearTimeout(timeout);
  }
}

async function loadCandidateRows(
  table: KnownTable,
  keys: string[],
): Promise<ReconcileCandidateRow[]> {
  const spec = getTableSpec(table);
  if (!spec || keys.length === 0) return [];
  const columns = (await sqlClient.unsafe(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1`,
    [table] as never[],
  )) as Array<{ column_name: string }>;
  const hasDeletedAt = columns.some((c) => c.column_name === "deleted_at");
  const rows = (await sqlClient.unsafe(
    `SELECT id::text AS key, "${spec.updatedAtColumn}" AS row_time${
      hasDeletedAt ? ", deleted_at" : ""
    } FROM "${spec.name}" WHERE id::text = ANY($1::text[])`,
    [keys] as never[],
  )) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    key: String(row.key),
    rowTime:
      row.row_time == null ? null : new Date(row.row_time as string).toISOString(),
    softDeleted: hasDeletedAt && row.deleted_at != null,
  }));
}

export type DeleteGuardResult = {
  allowed: string[];
  blocked: string[];
  /** True when the delete history could not be checked; missing-row copies are held back. */
  unavailable: boolean;
};

/**
 * Filter keys of rows that are missing on the other side.
 * `source` is where the surviving copy lives: "local" reads this core's rows,
 * "peer" asks the peer for the rows.
 */
export async function filterDeletedStubsForReconcile(
  table: KnownTable,
  keys: string[],
  loadRows: (keys: string[]) => Promise<ReconcileCandidateRow[]>,
): Promise<DeleteGuardResult> {
  const entity = syncEntityForTable(table);
  if (!entity || keys.length === 0) {
    return { allowed: keys, blocked: [], unavailable: false };
  }
  try {
    const [rows, events] = await Promise.all([
      loadRows(keys),
      fetchLatestSyncEventsFromLeader(entity, keys),
    ]);
    const rowByKey = new Map(rows.map((row) => [row.key, row] as const));
    const eventById = new Map(events.map((e) => [e.entityId, e] as const));
    const allowed: string[] = [];
    const blocked: string[] = [];
    for (const key of keys) {
      const row = rowByKey.get(key);
      if (row && isDeletedStub(row, eventById.get(key))) blocked.push(key);
      else allowed.push(key);
    }
    return { allowed, blocked, unavailable: false };
  } catch {
    // Fail closed for missing-row copies: a delayed repair is safer than
    // resurrecting deleted rows. Drift repair is not filtered.
    return { allowed: [], blocked: [], unavailable: true };
  }
}

export async function loadLocalCandidateRows(
  table: KnownTable,
  keys: string[],
): Promise<ReconcileCandidateRow[]> {
  return loadCandidateRows(table, keys);
}

