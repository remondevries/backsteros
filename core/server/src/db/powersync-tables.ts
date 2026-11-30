/**
 * Canonical PowerSync publication / sync-rule tables (Tier A/B metadata).
 * Keep in sync with deploy/powersync/sync-config.yaml streams.
 * Do not add Tier C/D blob tables (PDF bytes, markdown bodies).
 * `document_search_index` is server-only FTS (OS-80) — never publish it.
 */
export const POWERSYNC_PUBLICATION_TABLES = [
  "projects",
  "tasks",
  "documents",
  "organizations",
  "contacts",
  "areas",
  "letters",
  "avatars",
  "mentions",
  "workspace_settings",
  "bank_accounts",
  "financial_categories",
  "financial_goals",
  "financial_recurrings",
  "cashflow_planner_entries",
  "habits",
  "meetings",
  "task_comments",
  "task_activities",
  "time_entries",
  "contact_relationships",
  "crm_relationship_labels",
  "crm_groups",
  "crm_group_members",
  "crm_activities",
  "task_labels",
  "email_threads",
  "email_thread_comments",
  // OS-204 / OS-202 — already in sync-config.yaml; must be published so
  // PowerSync can stream them (download-only — see sync-constants).
  "document_activities",
  "document_versions",
  "pdf_export_brands",
  "pdf_export_document_settings",
] as const;

export type PowerSyncPublicationTable =
  (typeof POWERSYNC_PUBLICATION_TABLES)[number];
