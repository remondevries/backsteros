import type { SyncEntity } from "../../lib/sync-constants.js";
import type { ReplicatedTable } from "./constants.js";

/**
 * Map sync_event / nudge entity names → table-twin tables to push/pull
 * immediately after a write (not only on the periodic tick).
 */
const ENTITY_REPLICATION_TABLES: Partial<
  Record<SyncEntity | string, readonly ReplicatedTable[]>
> = {
  project: ["projects"],
  project_update: ["project_updates"],
  // Status changes start, stop, add and remove time entries.
  task: ["tasks", "task_images", "time_entries"],
  task_label: ["task_labels"],
  document: [
    "documents",
    "document_activities",
    "document_versions",
    "pdf_export_document_settings",
  ],
  document_activity: ["document_activities"],
  document_version: ["document_versions"],
  pdf_export_brand: ["pdf_export_brands"],
  pdf_export_document_settings: ["pdf_export_document_settings"],
  area: ["areas"],
  organization: ["organizations", "avatars"],
  contact: ["contacts", "avatars"],
  letter: ["letters", "letter_attachments"],
  workspace_setting: ["workspace_settings"],
  bank_account: ["bank_accounts", "avatars"],
  financial_category: ["financial_categories"],
  financial_goal: ["financial_goals"],
  financial_recurring: ["financial_recurrings"],
  cashflow_planner_entry: ["cashflow_planner_entries"],
  financial_transaction: ["financial_import_batches", "financial_transactions"],
  client_estimate: ["client_estimates"],
  habit: ["habits", "tasks"],
  // Agenda parent first so meetings.external_calendar_event_id lands linked.
  meeting: ["external_calendar_events", "meetings", "crm_activities"],
  task_comment: ["task_comments", "task_activities", "task_images"],
  contact_relationship: ["contact_relationships"],
  crm_relationship_label: ["crm_relationship_labels"],
  crm_group: ["crm_groups"],
  crm_group_member: ["crm_group_members"],
  crm_activity: ["crm_activities"],
  task_activity: ["task_activities"],
  time_entry: ["time_entries"],
  email_thread: ["email_threads"],
  email_thread_comment: ["email_thread_comments"],
  recurring_task: ["recurring_tasks"],
  mention: ["mentions"],
  document_property_type: ["document_property_types"],
  /** Avatar blob metadata (contact / org / bank account chrome). */
  avatar: ["avatars"],
  /** API keys + audit rows minted/revoked on either core must twin immediately. */
  api_key: ["api_keys", "api_key_audit_logs"],
  space_publish_setting: ["space_publish_settings"],
  space_site_key: ["space_site_keys"],
  chat_conversation: ["chat_conversations", "chat_messages"],
  chat_message: ["chat_messages", "chat_conversations"],
};

export function replicatedTablesForEntity(
  entity: string | null | undefined,
): ReplicatedTable[] {
  const key = entity?.trim();
  if (!key) return [];
  return [...(ENTITY_REPLICATION_TABLES[key] ?? [])];
}

export function replicatedTablesForEntities(
  entities: Iterable<string | null | undefined>,
): ReplicatedTable[] {
  const out = new Set<ReplicatedTable>();
  for (const entity of entities) {
    for (const table of replicatedTablesForEntity(entity)) {
      out.add(table);
    }
  }
  return [...out];
}
