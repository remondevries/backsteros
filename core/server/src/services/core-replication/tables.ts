import type { BootstrapTable, ReplicatedTable } from "./constants.js";
import {
  BOOTSTRAP_TABLES,
  REPLICATED_TABLES,
} from "./constants.js";

export type KnownTable = ReplicatedTable | BootstrapTable;

export type TableSpec = {
  /** Postgres table name. */
  name: KnownTable;
  /** Primary key column(s) in snake_case. */
  pk: readonly string[];
  /** Column used for change ordering (snake_case). */
  updatedAtColumn: string;
  /** Optional SQL WHERE fragment (without WHERE). */
  whereSql?: string;
  /** True when the table may be absent on older peers. */
  optional?: boolean;
};

function spec(
  name: KnownTable,
  pk: readonly string[],
  updatedAtColumn = "updated_at",
  extra?: Partial<Pick<TableSpec, "whereSql" | "optional">>,
): TableSpec {
  return { name, pk, updatedAtColumn, ...extra };
}

/**
 * Specs for every replicated table. Order matches BOOTSTRAP_TABLES / FK parents.
 */
const TABLE_SPECS: TableSpec[] = [
  spec("users", ["id"], "created_at"),
  spec("workspaces", ["id"]),
  spec("workspace_members", ["workspace_id", "user_id"], "created_at"),
  spec("workspace_settings", ["workspace_id"]),
  spec("workspace_integration_secrets", ["workspace_id"]),
  spec("areas", ["id"]),
  spec("organizations", ["id"]),
  spec("contacts", ["id"]),
  spec("contact_relationships", ["id"]),
  spec("crm_relationship_labels", ["id"]),
  spec("crm_groups", ["id"]),
  spec("crm_group_members", ["id"]),
  spec("crm_activities", ["id"]),
  spec("projects", ["id"]),
  spec("project_updates", ["id"], "updated_at", { optional: true }),
  spec("project_plausible", ["project_id"], "updated_at", { optional: true }),
  spec("project_google_analytics", ["project_id"], "updated_at", {
    optional: true,
  }),
  spec("project_search_console", ["project_id"], "updated_at", {
    optional: true,
  }),
  spec("project_pagespeed", ["project_id"], "updated_at", { optional: true }),
  spec("habits", ["id"]),
  spec("bank_accounts", ["id"]),
  spec("financial_categories", ["id"]),
  spec("financial_goals", ["id"]),
  spec("financial_recurrings", ["id"]),
  spec("cashflow_planner_entries", ["id"], "updated_at", { optional: true }),
  spec("tasks", ["id"]),
  spec("task_labels", ["id"]),
  spec("documents", ["id"]),
  spec("space_publish_settings", ["id"], "updated_at", { optional: true }),
  spec("space_site_keys", ["id"], "updated_at", { optional: true }),
  /** Coalesced edits bump updated_at — cursor must track merges, not insert time. */
  spec("document_activities", ["id"], "updated_at", { optional: true }),
  /** Upserts bump updated_at when coalesced writes refresh the same content_version. */
  spec("document_versions", ["id"], "updated_at", { optional: true }),
  spec("pdf_export_brands", ["id"], "updated_at", { optional: true }),
  spec("pdf_export_document_settings", ["id"], "updated_at", {
    optional: true,
  }),
  spec("letters", ["id"]),
  spec("letter_attachments", ["id"], "updated_at", { optional: true }),
  spec("task_attachments", ["id"], "updated_at", { optional: true }),
  spec("task_images", ["id"], "updated_at", { optional: true }),
  /** Before meetings (external_calendar_event_id FK). Optional for peer schema lag. */
  spec("external_calendar_events", ["id"], "updated_at", { optional: true }),
  spec("meetings", ["id"], "updated_at", { optional: true }),
  spec("meeting_scheduling_settings", ["workspace_id"], "updated_at", {
    optional: true,
  }),
  spec("avatars", ["id"]),
  spec("mentions", ["id"], "created_at"),
  spec("email_threads", ["id"], "updated_at", { optional: true }),
  spec("email_thread_comments", ["id"], "updated_at", { optional: true }),
  spec("task_comments", ["id"]),
  spec("task_activities", ["id"], "created_at"),
  spec("time_entries", ["id"], "updated_at", { optional: true }),
  spec("time_entry_syncs", ["time_entry_id"], "updated_at", { optional: true }),
  spec("meeting_time_entries", ["meeting_id"], "updated_at", { optional: true }),
  spec("recurring_tasks", ["id"], "updated_at", { optional: true }),
  spec("device_push_tokens", ["id"], "updated_at", { optional: true }),
  spec("entity_counters", ["workspace_id", "entity", "scope_id"]),
  spec("api_keys", ["id"]),
  /** After api_keys (api_key_id FK) + contacts (contact_id). Optional for peer lag. */
  spec("agents", ["id"], "updated_at", { optional: true }),
  /** Insert-only; cursor on created_at. Optional for peer schema lag after 0157. */
  spec("api_key_audit_logs", ["id"], "created_at", { optional: true }),
  /** Insert-only; cursor on created_at. */
  spec("financial_import_batches", ["id"], "created_at"),
  spec("financial_transactions", ["id"]),
  spec("financial_transaction_tombstones", ["id"], "created_at", { optional: true }),
  spec("client_estimates", ["id"], "updated_at", { optional: true }),
  spec("document_property_types", ["id"], "updated_at", { optional: true }),
  spec("auto_review_webhook_deliveries", ["id"], "updated_at", {
    optional: true,
  }),
  spec("chat_conversations", ["id"], "updated_at", { optional: true }),
  spec("chat_messages", ["id"], "updated_at", { optional: true }),
  spec("chat_webhook_events", ["id"], "processed_at", { optional: true }),
  spec("social_accounts", ["id"], "updated_at", { optional: true }),
  spec("social_provider_credentials", ["workspace_id", "provider", "account_kind"], "updated_at", {
    optional: true,
  }),
  spec("social_saved_items", ["workspace_id", "id"], "updated_at", { optional: true }),
];

const specByName = new Map<KnownTable, TableSpec>(
  TABLE_SPECS.map((entry) => [entry.name, entry]),
);

export function getTableSpec(table: KnownTable): TableSpec | null {
  return specByName.get(table) ?? null;
}

export function listReplicatedTableSpecs(): TableSpec[] {
  return REPLICATED_TABLES.map((name) => {
    const found = specByName.get(name);
    if (!found) {
      throw new Error(`missing TableSpec for replicated table ${name}`);
    }
    return found;
  });
}

export function listBootstrapTableSpecs(): TableSpec[] {
  return BOOTSTRAP_TABLES.map((name) => {
    const found = specByName.get(name);
    if (!found) {
      throw new Error(`missing TableSpec for bootstrap table ${name}`);
    }
    return found;
  });
}

export function rowIdFromPk(
  row: Record<string, unknown>,
  pk: readonly string[],
): string {
  return pk.map((col) => String(row[col] ?? "")).join("|");
}

export function isReplicatedTableName(name: string): name is ReplicatedTable {
  return (REPLICATED_TABLES as readonly string[]).includes(name);
}

export function isBootstrapTableName(name: string): name is BootstrapTable {
  return (BOOTSTRAP_TABLES as readonly string[]).includes(name);
}
