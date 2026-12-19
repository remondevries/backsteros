/**
 * bunq transaction safety-net sync (cloud only).
 *
 * Primary trigger is the bunq MUTATION callback (instant, see
 * bunq-callbacks.ts); this timer only catches callbacks bunq failed to
 * deliver. Reuses {@link syncBankAccountFromBunq} (same path as Finance Sync).
 * Read-only: never creates, approves, or sends payments/proposals.
 *
 * BUNQ_TRANSACTION_SYNC_INTERVAL_MINUTES: default 30 on cloud; 0 = off.
 */

import { BunqApiError } from "../../lib/bunq-client.js";
import { createPeriodicSync } from "../integration-sync/periodic-sync.js";
import { bunqTransactionSyncGate } from "./transaction-sync-gates.js";

export const BUNQ_TRANSACTION_SYNC_INTERVAL_ENV =
  "BUNQ_TRANSACTION_SYNC_INTERVAL_MINUTES" as const;
export const BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES = 30;

export type BunqTransactionSyncTarget = {
  workspaceId: string;
  bankAccountId: string;
};

/** Rate-limit / session / auth failures → back off the next scheduled attempt. */
export function isBunqTransactionSyncBackoffError(error: unknown): boolean {
  if (!(error instanceof BunqApiError)) return false;
  if (error.status === 429 || error.status === 401 || error.status === 403) {
    return true;
  }
  if (error.code === "bunq_auth_rejected") return true;
  const hay = `${error.message} ${error.code ?? ""}`.toLowerCase();
  return (
    hay.includes("session") ||
    hay.includes("rate limit") ||
    hay.includes("too many request")
  );
}

export async function listBunqTransactionSyncTargets(): Promise<
  BunqTransactionSyncTarget[]
> {
  const { and, eq, isNotNull, isNull, sql } = await import("drizzle-orm");
  const { db } = await import("../../db/index.js");
  const { bankAccounts, workspaceIntegrationSecrets } = await import(
    "../../db/schema.js"
  );
  const { BUNQ_PERSONAL_BANK_ACCOUNT_KEY } = await import(
    "../bunq-personal-bank-account.js"
  );
  const rows = await db
    .select({
      workspaceId: bankAccounts.workspaceId,
      bankAccountId: bankAccounts.id,
    })
    .from(bankAccounts)
    .innerJoin(
      workspaceIntegrationSecrets,
      eq(workspaceIntegrationSecrets.workspaceId, bankAccounts.workspaceId),
    )
    .where(
      and(
        eq(bankAccounts.key, BUNQ_PERSONAL_BANK_ACCOUNT_KEY),
        isNull(bankAccounts.deletedAt),
        isNotNull(workspaceIntegrationSecrets.bunqApiKey),
        sql`length(trim(${workspaceIntegrationSecrets.bunqApiKey})) > 0`,
        isNotNull(workspaceIntegrationSecrets.bunqLastConnectedAt),
      ),
    );
  return rows.map((row) => ({
    workspaceId: row.workspaceId,
    bankAccountId: row.bankAccountId,
  }));
}

export const bunqPeriodicSync = createPeriodicSync<BunqTransactionSyncTarget>({
  name: "bunq-tx-sync",
  intervalEnv: BUNQ_TRANSACTION_SYNC_INTERVAL_ENV,
  defaultMinutes: BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES,
  keyOf: (target) => target.bankAccountId,
  listTargets: listBunqTransactionSyncTargets,
  sync: async (target) => {
    // Lazy: keeps unit tests free of DATABASE_URL / bunq client imports.
    const { syncBankAccountFromBunq } = await import("./bunq-sync.js");
    const result = await syncBankAccountFromBunq(
      target.workspaceId,
      target.bankAccountId,
    );
    return result
      ? {
          summary: `fetched=${result.fetched} inserted=${result.inserted}`,
          lastSyncedAt: result.lastSyncedAt,
        }
      : null;
  },
  isInFlight: (target) => bunqTransactionSyncGate.isInFlight(target.bankAccountId),
  isBackoffError: isBunqTransactionSyncBackoffError,
});

export function startBunqTransactionSyncScheduler(
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  return bunqPeriodicSync.start(env);
}
