/**
 * Moneybird financial-mutation safety-net sync (cloud only).
 *
 * Primary trigger is the Moneybird `financial_statement_*` webhook (a bank
 * feed import creates a statement); this timer catches anything missed.
 * Reuses {@link syncBankAccountFromMoneybird} (same path as Finance Sync).
 *
 * MONEYBIRD_TRANSACTION_SYNC_INTERVAL_MINUTES: default 30 on cloud; 0 = off.
 */

import { MoneybirdApiError } from "../../lib/moneybird-client.js";
import { createPeriodicSync } from "../integration-sync/periodic-sync.js";
import { moneybirdTransactionSyncGate } from "./transaction-sync-gates.js";

export const MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV =
  "MONEYBIRD_TRANSACTION_SYNC_INTERVAL_MINUTES" as const;
export const MONEYBIRD_TRANSACTION_SYNC_DEFAULT_MINUTES = 30;

/**
 * Known business ledgers that must stay linked for scheduled sync.
 * Business Moneybird / Adyen, BTW-spaarrekening, + ING Business.
 */
export const KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS = [
  {
    bankAccountId: "Tebe0FmpVjcn8MAXQXDPf",
    ibanOrMask: "NL97ADYB1000071116",
    moneybirdFinancialAccountId: "497155704542463902",
  },
  {
    bankAccountId: "SiEVxUJa-Nl13LwNWYELo",
    ibanOrMask: "NL85ADYB1000070653",
    moneybirdFinancialAccountId: "497155928550802773",
  },
  {
    bankAccountId: "dgflA0At7owxrb6ENu_LF",
    ibanOrMask: "NL80INGB0008304884",
    moneybirdFinancialAccountId: "246474404306880387",
  },
] as const;

export type MoneybirdTransactionSyncTarget = {
  workspaceId: string;
  bankAccountId: string;
};

/** Rate-limit / auth failures → back off the next scheduled attempt. */
export function isMoneybirdTransactionSyncBackoffError(
  error: unknown,
): boolean {
  if (!(error instanceof MoneybirdApiError)) return false;
  if (error.status === 429 || error.status === 401 || error.status === 403) {
    return true;
  }
  const hay = `${error.message} ${error.code ?? ""}`.toLowerCase();
  return (
    hay.includes("rate limit") ||
    hay.includes("too many request") ||
    hay.includes("throttl")
  );
}

/**
 * Ensure Business Moneybird + ING Business keep their Moneybird financial
 * account ids. Only fills missing/blank links — never overwrites a different id.
 */
export async function ensureKnownMoneybirdFinancialAccountLinks(): Promise<{
  linked: string[];
  alreadyLinked: string[];
}> {
  const { and, eq, isNull } = await import("drizzle-orm");
  const { db } = await import("../../db/index.js");
  const { bankAccounts } = await import("../../db/schema.js");

  const linked: string[] = [];
  const alreadyLinked: string[] = [];
  const now = new Date();

  for (const known of KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS) {
    const [row] = await db
      .select({
        id: bankAccounts.id,
        moneybirdFinancialAccountId: bankAccounts.moneybirdFinancialAccountId,
      })
      .from(bankAccounts)
      .where(
        and(eq(bankAccounts.id, known.bankAccountId), isNull(bankAccounts.deletedAt)),
      )
      .limit(1);
    if (!row) continue;
    const current = row.moneybirdFinancialAccountId?.trim() || "";
    if (current === known.moneybirdFinancialAccountId) {
      alreadyLinked.push(known.bankAccountId);
      continue;
    }
    if (current) {
      // Different id already set — leave alone; log for ops.
      console.warn(
        `[moneybird-tx-sync] skip link ${known.bankAccountId}: already has moneybirdFinancialAccountId=${current}`,
      );
      alreadyLinked.push(known.bankAccountId);
      continue;
    }
    await db
      .update(bankAccounts)
      .set({
        moneybirdFinancialAccountId: known.moneybirdFinancialAccountId,
        updatedAt: now,
      })
      .where(
        and(eq(bankAccounts.id, known.bankAccountId), isNull(bankAccounts.deletedAt)),
      );
    linked.push(known.bankAccountId);
    console.info(
      `[moneybird-tx-sync] linked ${known.bankAccountId} → Moneybird financial account ${known.moneybirdFinancialAccountId}`,
    );
  }

  return { linked, alreadyLinked };
}

export async function listMoneybirdTransactionSyncTargets(): Promise<
  MoneybirdTransactionSyncTarget[]
> {
  await ensureKnownMoneybirdFinancialAccountLinks();

  const { and, eq, isNotNull, isNull, sql } = await import("drizzle-orm");
  const { db } = await import("../../db/index.js");
  const { bankAccounts, workspaceIntegrationSecrets } = await import(
    "../../db/schema.js"
  );

  const knownIds = KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS.map(
    (row) => row.bankAccountId,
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
        isNull(bankAccounts.deletedAt),
        isNotNull(bankAccounts.moneybirdFinancialAccountId),
        sql`length(trim(${bankAccounts.moneybirdFinancialAccountId})) > 0`,
        isNotNull(workspaceIntegrationSecrets.moneybirdApiToken),
        sql`length(trim(${workspaceIntegrationSecrets.moneybirdApiToken})) > 0`,
        isNotNull(workspaceIntegrationSecrets.moneybirdAdministrationId),
        sql`length(trim(${workspaceIntegrationSecrets.moneybirdAdministrationId})) > 0`,
      ),
    );

  // Prefer the known business ledgers first, then any other linked accounts.
  const seen = new Set<string>();
  const ordered: MoneybirdTransactionSyncTarget[] = [];
  for (const id of knownIds) {
    const row = rows.find((r) => r.bankAccountId === id);
    if (!row || seen.has(row.bankAccountId)) continue;
    seen.add(row.bankAccountId);
    ordered.push({
      workspaceId: row.workspaceId,
      bankAccountId: row.bankAccountId,
    });
  }
  for (const row of rows) {
    if (seen.has(row.bankAccountId)) continue;
    seen.add(row.bankAccountId);
    ordered.push({
      workspaceId: row.workspaceId,
      bankAccountId: row.bankAccountId,
    });
  }
  return ordered;
}

export const moneybirdPeriodicSync =
  createPeriodicSync<MoneybirdTransactionSyncTarget>({
    name: "moneybird-tx-sync",
    intervalEnv: MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV,
    defaultMinutes: MONEYBIRD_TRANSACTION_SYNC_DEFAULT_MINUTES,
    keyOf: (target) => target.bankAccountId,
    listTargets: listMoneybirdTransactionSyncTargets,
    sync: async (target) => {
      // Lazy: keeps unit tests free of DATABASE_URL / Moneybird client imports.
      const { syncBankAccountFromMoneybird } = await import("./moneybird-sync.js");
      const result = await syncBankAccountFromMoneybird(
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
    isInFlight: (target) =>
      moneybirdTransactionSyncGate.isInFlight(target.bankAccountId),
    isBackoffError: isMoneybirdTransactionSyncBackoffError,
  });

export function startMoneybirdTransactionSyncScheduler(
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  const stop = moneybirdPeriodicSync.start(env);
  if (moneybirdPeriodicSync.intervalMs(env) > 0) {
    // Link known business ledgers now so ING Business is not waiting on the
    // first deferred tick to receive its moneybirdFinancialAccountId.
    void ensureKnownMoneybirdFinancialAccountLinks().catch((error) => {
      console.error(
        "[moneybird-tx-sync] failed to ensure known financial account links",
        error instanceof Error ? error.message : error,
      );
    });
  }
  return stop;
}
