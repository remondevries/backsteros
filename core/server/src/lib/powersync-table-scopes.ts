/**
 * Map PowerSync upload tables to the API key write scopes that may mutate them.
 * Tokens minted for an API key carry `scopes`; /powersync/write enforces this.
 */

import type { ApiKeyScope } from "@backsteros/contracts";

import type { PowerSyncTable } from "./sync-constants.js";
import { hasScope } from "./crypto.js";

const TABLE_WRITE_SCOPE: Record<PowerSyncTable, ApiKeyScope> = {
  projects: "projects:write",
  tasks: "tasks:write",
  documents: "documents:write",
  areas: "projects:write",
  organizations: "organizations:write",
  contacts: "contacts:write",
  letters: "letters:write",
  workspace_settings: "settings:write",
  bank_accounts: "finance:write",
  financial_categories: "finance:write",
  financial_goals: "finance:write",
  financial_recurrings: "finance:write",
  cashflow_planner_entries: "finance:write",
  habits: "tasks:write",
  meetings: "tasks:write",
  task_comments: "tasks:write",
  contact_relationships: "contacts:write",
  crm_relationship_labels: "contacts:write",
  crm_groups: "contacts:write",
  crm_group_members: "contacts:write",
  crm_activities: "contacts:write",
  task_labels: "tasks:write",
  email_threads: "email:send",
  email_thread_comments: "email:send",
};

export function writeScopeForPowerSyncTable(
  table: string,
): ApiKeyScope | null {
  if (table in TABLE_WRITE_SCOPE) {
    return TABLE_WRITE_SCOPE[table as PowerSyncTable];
  }
  return null;
}

/**
 * Whether the caller may upload a mutation for `table`.
 * - No scopes listed (local_shell / owner JWT without scopes claim) → allow.
 * - Otherwise require the table's write scope.
 */
export function canWritePowerSyncTable(
  table: string,
  scopes: readonly string[] | null | undefined,
): boolean {
  if (!scopes || scopes.length === 0) return true;
  const required = writeScopeForPowerSyncTable(table);
  if (!required) return false;
  return hasScope(scopes as ApiKeyScope[], required);
}

export const POWERSYNC_SCOPE_DENIED = "POWERSYNC_SCOPE_DENIED" as const;
