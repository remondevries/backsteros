/**
 * Tables kept in lockstep between local-core and cloud-core via the
 * replication worker. Live changes replicate in both directions.
 *
 * Phase B: full Tier A/B workspace twin (+ agent-facing email/task activity),
 * not the Phase A meetings-only subset. PDFs and PTY stay local-only.
 */
export const REPLICATED_TABLES = [
  "users",
  "workspaces",
  "workspace_members",
  "workspace_settings",
  "workspace_integration_secrets",
  "areas",
  "organizations",
  "contacts",
  "contact_relationships",
  "crm_relationship_labels",
  "crm_groups",
  "crm_group_members",
  "crm_activities",
  "projects",
  /** Changelog / incident / maintenance posts shown on the client portal status page. */
  "project_updates",
  /** Codebase Plausible Stats credentials. REST-only; the key is never PowerSynced. */
  "project_plausible",
  /** Codebase Google Analytics property. REST-only; tokens stay on the workspace connection. */
  "project_google_analytics",
  /** Codebase Search Console property. REST-only; tokens stay on the workspace connection. */
  "project_search_console",
  /** Page a codebase is checked on at PageSpeed. REST-only; scores stay core-local. */
  "project_pagespeed",
  "habits",
  "bank_accounts",
  "financial_categories",
  "financial_goals",
  "financial_recurrings",
  "cashflow_planner_entries",
  "tasks",
  "task_labels",
  "documents",
  /** Site keys / public base URL for Spaces publish (after documents FK parent). */
  "space_publish_settings",
  "space_site_keys",
  "document_activities",
  "document_versions",
  "pdf_export_brands",
  "pdf_export_document_settings",
  "letters",
  "letter_attachments",
  "task_attachments",
  /** Description/comment image metadata; bytes via R2 or peer pull (OS-90). */
  "task_images",
  /** Read-only Google agenda blocks; FK parent of meetings.external_calendar_event_id. */
  "external_calendar_events",
  "meetings",
  "meeting_scheduling_settings",
  "avatars",
  "mentions",
  "email_threads",
  "email_thread_comments",
  "task_comments",
  "task_activities",
  "time_entries",
  "time_entry_syncs",
  "meeting_time_entries",
  "recurring_tasks",
  "device_push_tokens",
  "entity_counters",
  "api_keys",
  /**
   * Agent personas (id, name, contact_id, enabled, …). Webhook URL + secret
   * ciphertext are stripped on the wire — secrets stay on the core that holds
   * them (typically cloud). chat_threads / messages stay local-first for now.
   */
  "agents",
  /** Append-only audit trail for API key create / revoke / rotate (OS-139). */
  "api_key_audit_logs",
  /** CSV import metadata; FK parent of financial_transactions.import_batch_id. Bytes via R2. */
  "financial_import_batches",
  "financial_transactions",
  "financial_transaction_tombstones",
  /** Portal client estimates (Finance Estimates / Financials ACL). */
  "client_estimates",
  "document_property_types",
  "auto_review_webhook_deliveries",
  /** Chatwoot website-chat mirror (Communication → Chat). Tier C; REST on each core. */
  "chat_conversations",
  "chat_messages",
  "chat_webhook_events",
  /**
   * Network accounts (Zernio, Bluesky, Facebook, Instagram). Ids are derived
   * from provider + external id, so both cores write the same row.
   */
  "social_accounts",
  /** Direct-provider sign-ins (Bluesky app password, Meta app + Page tokens). */
  "social_provider_credentials",
  /** Network Saved (posts, searches, accounts). */
  "social_saved_items",
] as const;

export type ReplicatedTable = (typeof REPLICATED_TABLES)[number];

/**
 * One-shot bootstrap copy (`replication:bootstrap`). Same ordered set as live
 * sync so foreign-key parents land before children.
 */
export const BOOTSTRAP_TABLES: readonly ReplicatedTable[] = REPLICATED_TABLES;

export type BootstrapTable = ReplicatedTable;

/** Legacy portal key name — old bootstrap copied only this row. */
export const LEGACY_BOOTSTRAP_API_KEY_NAME = "Meetings";

/** @deprecated Busy-only task filter removed in Phase B full twin. */
export const CALENDAR_BUSY_TASK_LEGACY_SOURCE = "calendar_busy";

/** Hostnames that must never be used as CORE_REPLICATION_PEER_URL (agents HTTPS door). */
export { AGENTS_DOOR_HOSTNAMES } from "../../lib/agents-public-url.js";
