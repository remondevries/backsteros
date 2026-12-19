/**
 * Moneybird `financial_statement_*` webhook → instant ledger sync.
 *
 * Moneybird has no per-mutation webhook; a bank-feed import (Adyen, ING)
 * lands as a financial statement, so a statement event is the "new
 * transactions" signal. The payload is only a hint: we re-read from the
 * Moneybird API through the normal sync (never trust webhook amounts).
 *
 * The Moneybird webhook must subscribe to these events; until it does, the
 * 30-minute safety-net scheduler keeps catching up.
 */

import { isCloudCoreRole } from "../integration-sync/periodic-sync.js";

export const MONEYBIRD_FINANCE_WEBHOOK_EVENTS = [
  "financial_statement_created",
  "financial_statement_updated",
  "financial_statement_destroyed",
] as const;

type Payload = {
  action?: string;
  entity?: Record<string, unknown> | null;
};

function financialAccountIdOf(payload: Payload): string | null {
  const raw = payload.entity?.financial_account_id;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number") return String(raw);
  return null;
}

export function isMoneybirdFinancialStatementAction(action: unknown): boolean {
  return typeof action === "string" && action.startsWith("financial_statement_");
}

/**
 * Starts the sync(s) without awaiting them so Moneybird gets its ACK at once.
 * Runs on cloud-core only (the public door only reaches cloud anyway).
 */
export async function handleMoneybirdFinancialStatementWebhook(
  payload: Payload,
): Promise<{ handled: boolean; skipped?: string; accounts?: number }> {
  if (!isMoneybirdFinancialStatementAction(payload.action)) {
    return { handled: false, skipped: "not_financial_statement" };
  }
  if (!isCloudCoreRole()) return { handled: false, skipped: "not_cloud" };

  const { listMoneybirdTransactionSyncTargets } = await import(
    "./moneybird-transaction-sync-scheduler.js"
  );
  const targets = await listMoneybirdTransactionSyncTargets();
  const financialAccountId = financialAccountIdOf(payload);
  let matched = targets;
  if (financialAccountId) {
    const { inArray } = await import("drizzle-orm");
    const { db } = await import("../../db/index.js");
    const { bankAccounts } = await import("../../db/schema.js");
    const ids = targets.map((target) => target.bankAccountId);
    const rows = ids.length
      ? await db
          .select({
            id: bankAccounts.id,
            moneybirdFinancialAccountId: bankAccounts.moneybirdFinancialAccountId,
          })
          .from(bankAccounts)
          .where(inArray(bankAccounts.id, ids))
      : [];
    const linked = new Set(
      rows
        .filter((row) => row.moneybirdFinancialAccountId?.trim() === financialAccountId)
        .map((row) => row.id),
    );
    // Unknown account id → sync everything rather than miss the import.
    if (linked.size > 0) {
      matched = targets.filter((target) => linked.has(target.bankAccountId));
    }
  }

  const { syncBankAccountFromMoneybird } = await import("./moneybird-sync.js");
  for (const target of matched) {
    void syncBankAccountFromMoneybird(target.workspaceId, target.bankAccountId).catch(
      (error) => {
        console.warn(
          `[moneybird-webhook] sync failed ${target.bankAccountId}:`,
          error instanceof Error ? error.message : error,
        );
      },
    );
  }
  return { handled: true, accounts: matched.length };
}
