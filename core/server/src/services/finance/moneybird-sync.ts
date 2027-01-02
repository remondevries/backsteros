import { and, eq, isNull } from "drizzle-orm";

import type { MoneybirdBankAccountSyncResult } from "@backsteros/contracts";
import { isBalanceAffectingFinancialSettlement } from "@backsteros/contracts";

import { db } from "../../db/index.js";
import { bankAccounts, financialTransactions } from "../../db/schema.js";
import {
  MoneybirdApiError,
  MoneybirdClient,
  type MoneybirdFinancialMutation,
} from "../../lib/moneybird-client.js";
import { newId } from "../../lib/crypto.js";
import { getMoneybirdCredentials } from "../moneybird-settings.js";
import { assignTransferCategoriesOnImport } from "./assign-transfer-category.js";
import {
  isCapturedMoneybirdMutation,
  matchSettledReplacements,
} from "./moneybird-settlement-match.js";
import {
  getBankAccountById,
  commitFinancialTransactionCreates,
  commitFinancialTransactionDeletes,
  commitFinancialTransactionLedgerRefreshes,
} from "./finance.js";
import type { FinancialTransactionSyncCreateInput } from "./finance.js";
import { mapMoneybirdMutationToLedgerRow, parseMoneybirdPeriodBounds } from "./moneybird-sync-map.js";
import { moneybirdTransactionSyncGate } from "./transaction-sync-gates.js";

export {
  mapMoneybirdMutationToLedgerRow,
  moneybirdMutationFingerprint,
  parseMoneybirdAmountToCents,
  parseMoneybirdPeriodBounds,
} from "./moneybird-sync-map.js";

const MUTATION_FETCH_CHUNK = 100;

function defaultMoneybirdSyncPeriod(now = new Date()): string {
  const year = now.getFullYear();
  return `${year - 2}0101..${year}1231`;
}

function chunkIds<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function localMoneybirdVersion(raw: unknown): number | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const versionRaw = (raw as Record<string, unknown>).version;
  if (typeof versionRaw === "number" && Number.isFinite(versionRaw)) {
    return versionRaw;
  }
  if (typeof versionRaw === "string" && versionRaw.trim()) {
    const n = Number(versionRaw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function moneybirdLedgerAlignmentFingerprint(
  moneybirdFinancialAccountId: string,
): string {
  return `moneybird:ledger-alignment:${moneybirdFinancialAccountId}`;
}

async function fetchMoneybirdReportedBalanceCents(
  client: MoneybirdClient,
  moneybirdFinancialAccountId: string,
): Promise<number | null> {
  const ledgerAccounts = await client.listLedgerAccounts({
    stopWhenFinancialAccountId: moneybirdFinancialAccountId,
  });
  const ledger = ledgerAccounts.find(
    (row) => row.financialAccountId === moneybirdFinancialAccountId,
  );
  if (!ledger) return null;
  const values = await client.getBalanceSheetLedgerValues({
    period: "this_year",
  });
  return values.get(ledger.id) ?? null;
}

function mutationSumCents(
  mutations: MoneybirdFinancialMutation[],
  accountType: string | null | undefined,
): number {
  let sum = 0;
  for (const mutation of mutations) {
    const ledger = mapMoneybirdMutationToLedgerRow(mutation, accountType);
    if (!isBalanceAffectingFinancialSettlement(ledger.settlementState)) {
      continue;
    }
    sum += ledger.amountCents;
  }
  return sum;
}

async function upsertLedgerAlignmentRow(options: {
  workspaceId: string;
  bankAccountId: string;
  moneybirdFinancialAccountId: string;
  alignmentCents: number;
  reportedBalanceCents: number;
}): Promise<"inserted" | "updated" | "unchanged" | "removed"> {
  const {
    workspaceId,
    bankAccountId,
    moneybirdFinancialAccountId,
    alignmentCents,
    reportedBalanceCents,
  } = options;
  const fingerprint = moneybirdLedgerAlignmentFingerprint(
    moneybirdFinancialAccountId,
  );
  const [existing] = await db
    .select({
      id: financialTransactions.id,
      amountCents: financialTransactions.amountCents,
    })
    .from(financialTransactions)
    .where(
      and(
        eq(financialTransactions.workspaceId, workspaceId),
        eq(financialTransactions.bankAccountId, bankAccountId),
        eq(financialTransactions.fingerprint, fingerprint),
      ),
    )
    .limit(1);

  if (alignmentCents === 0) {
    if (existing) {
      await commitFinancialTransactionDeletes(workspaceId, [existing.id]);
      return "removed";
    }
    return "unchanged";
  }

  const bookedOn = new Date().toISOString().slice(0, 10);
  const row: { id: string } & FinancialTransactionSyncCreateInput = {
    id: existing?.id ?? newId(),
    bankAccountId,
    bookedOn,
    amountCents: alignmentCents,
    currency: "EUR",
    payee: "Moneybird",
    counterparty: null,
    memo: "Ledger balance alignment",
    balanceAfterCents: null,
    externalId: `moneybird-ledger-alignment:${moneybirdFinancialAccountId}`,
    fingerprint,
    sourceCode: "moneybird",
    sourceType: "ledger_alignment",
    settlementState: "settled",
    raw: {
      moneybird_ledger_alignment: true,
      moneybird_financial_account_id: moneybirdFinancialAccountId,
      reported_balance_cents: reportedBalanceCents,
    },
  };

  if (existing) {
    if (existing.amountCents === alignmentCents) return "unchanged";
    await commitFinancialTransactionLedgerRefreshes(workspaceId, [row]);
    return "updated";
  }
  await commitFinancialTransactionCreates(workspaceId, [row]);
  return "inserted";
}

export async function syncBankAccountFromMoneybird(
  workspaceId: string,
  bankAccountId: string,
  options?: { period?: string },
): Promise<MoneybirdBankAccountSyncResult | null> {
  const account = await getBankAccountById(workspaceId, bankAccountId);
  if (!account) return null;

  return moneybirdTransactionSyncGate.run(bankAccountId, () =>
    syncBankAccountFromMoneybirdUnlocked(
      workspaceId,
      bankAccountId,
      account,
      options,
    ),
  );
}

async function syncBankAccountFromMoneybirdUnlocked(
  workspaceId: string,
  bankAccountId: string,
  account: NonNullable<Awaited<ReturnType<typeof getBankAccountById>>>,
  options?: { period?: string },
): Promise<MoneybirdBankAccountSyncResult> {
  const moneybirdFinancialAccountId =
    account.moneybirdFinancialAccountId?.trim() || null;
  if (!moneybirdFinancialAccountId) {
    throw new MoneybirdApiError(
      400,
      "",
      "Bank account is not linked to a Moneybird financial account",
    );
  }

  const { apiToken, administrationId } =
    await getMoneybirdCredentials(workspaceId);
  if (!apiToken) {
    throw new MoneybirdApiError(
      400,
      "",
      "Moneybird API token is not configured",
    );
  }
  if (!administrationId) {
    throw new MoneybirdApiError(
      400,
      "",
      "Moneybird administration id is not configured",
    );
  }

  const client = new MoneybirdClient({ apiToken, administrationId });
  const period = options?.period?.trim() || defaultMoneybirdSyncPeriod();
  const periodBounds = parseMoneybirdPeriodBounds(period);
  const syncIds = await client.listFinancialMutationSyncIds({
    financialAccountId: moneybirdFinancialAccountId,
    period,
    state: "all",
  });
  const remoteById = new Map(syncIds.map((row) => [row.id, row]));
  const remoteIds = [...remoteById.keys()];
  const fetched = remoteIds.length;

  const alignmentFingerprint = moneybirdLedgerAlignmentFingerprint(
    moneybirdFinancialAccountId,
  );

  const localRows = await db
    .select({
      id: financialTransactions.id,
      externalId: financialTransactions.externalId,
      raw: financialTransactions.raw,
      fingerprint: financialTransactions.fingerprint,
      bookedOn: financialTransactions.bookedOn,
      amountCents: financialTransactions.amountCents,
      currency: financialTransactions.currency,
      payee: financialTransactions.payee,
      memo: financialTransactions.memo,
    })
    .from(financialTransactions)
    .where(
      and(
        eq(financialTransactions.workspaceId, workspaceId),
        eq(financialTransactions.bankAccountId, bankAccountId),
        eq(financialTransactions.sourceCode, "moneybird"),
      ),
    );

  const localByExternalId = new Map<
    string,
    { id: string; version: number | null }
  >();
  for (const row of localRows) {
    if (row.fingerprint === alignmentFingerprint) continue;
    if (!row.externalId) continue;
    localByExternalId.set(row.externalId, {
      id: row.id,
      version: localMoneybirdVersion(row.raw),
    });
  }

  const missingIds: string[] = [];
  const staleIds: string[] = [];
  const unchangedIds: string[] = [];
  for (const [id, remote] of remoteById) {
    const local = localByExternalId.get(id);
    if (!local) {
      missingIds.push(id);
      continue;
    }
    const remoteVersion = remote.version;
    if (
      remoteVersion == null ||
      local.version == null ||
      remoteVersion > local.version
    ) {
      staleIds.push(id);
    } else {
      unchangedIds.push(id);
    }
  }

  // Orphans: Moneybird dropped the mutation (common for card authorisations that
  // settle under a new id). Only remove rows whose booked_on falls inside the
  // sync period so wider history outside the filter is kept.
  const orphanIds: string[] = [];
  for (const row of localRows) {
    if (row.fingerprint === alignmentFingerprint) continue;
    if (!row.externalId) continue;
    if (remoteById.has(row.externalId)) continue;
    if (periodBounds) {
      if (row.bookedOn < periodBounds.from || row.bookedOn > periodBounds.to) {
        continue;
      }
    }
    orphanIds.push(row.id);
  }

  let inserted = 0;
  let updated = 0;
  let removed = 0;
  let duplicates = 0;

  // Fetch every remote mutation so we can refresh stale rows and compute the
  // mutation sum for Moneybird ledger alignment (balance-sheet vs mutations).
  const allMutations: MoneybirdFinancialMutation[] = [];
  for (const idChunk of chunkIds(remoteIds, MUTATION_FETCH_CHUNK)) {
    const mutations = await client.fetchFinancialMutationsByIds(idChunk);
    allMutations.push(...mutations);
  }

  const pendingInserts: Array<
    { id: string } & FinancialTransactionSyncCreateInput
  > = [];
  const pendingUpdates: Array<
    { id: string } & FinancialTransactionSyncCreateInput
  > = [];

  // Card authorisations settle under a new mutation id; the authorised
  // mutation stays in Moneybird as amount 0 / "captured" but drops out of the
  // synchronization list, so its local row shows up as an orphan. Carry that
  // row (same id, category, organization, notes, ...) over to the settled
  // mutation instead of deleting it and inserting a blank row.
  const replacedLocalIds = new Set<string>();
  const replacedRemoteIds = new Set<string>();
  const keptAmbiguousLocalIds = new Set<string>();
  if (orphanIds.length > 0) {
    const orphanIdSet = new Set(orphanIds);
    const orphanRows = localRows.filter(
      (row) => orphanIdSet.has(row.id) && row.externalId,
    );
    const orphanMutations = new Map<string, MoneybirdFinancialMutation>();
    let orphanLookupOk = true;
    try {
      for (const idChunk of chunkIds(
        orphanRows.map((row) => row.externalId!),
        MUTATION_FETCH_CHUNK,
      )) {
        const mutations = await client.fetchFinancialMutationsByIds(idChunk);
        for (const mutation of mutations) {
          orphanMutations.set(mutation.id, mutation);
        }
      }
    } catch (err) {
      orphanLookupOk = false;
      console.warn(
        "[moneybird-sync] orphan lookup failed; keeping orphan rows until the next sync:",
        err instanceof Error ? err.message : err,
      );
    }

    if (orphanLookupOk) {
      const capturedOrphans = orphanRows.filter((row) => {
        const mutation = orphanMutations.get(row.externalId!);
        return mutation != null && isCapturedMoneybirdMutation(mutation);
      });
      if (capturedOrphans.length > 0) {
        const missingSet = new Set(missingIds);
        const candidateInputs = new Map<
          string,
          { id: string } & FinancialTransactionSyncCreateInput
        >();
        const candidates = [];
        for (const mutation of allMutations) {
          if (!missingSet.has(mutation.id)) continue;
          if (
            mutation.financialAccountId &&
            mutation.financialAccountId !== moneybirdFinancialAccountId
          ) {
            continue;
          }
          const ledger = mapMoneybirdMutationToLedgerRow(mutation, account.type);
          candidates.push({
            externalId: ledger.externalId,
            bookedOn: ledger.bookedOn,
            amountCents: ledger.amountCents,
            currency: ledger.currency,
            payee: ledger.payee,
            memo: ledger.memo,
            settlementState: ledger.settlementState,
          });
          candidateInputs.set(ledger.externalId, {
            id: "",
            bankAccountId,
            bookedOn: ledger.bookedOn,
            amountCents: ledger.amountCents,
            currency: ledger.currency,
            payee: ledger.payee,
            counterparty: ledger.counterparty,
            memo: ledger.memo,
            balanceAfterCents: null,
            externalId: ledger.externalId,
            fingerprint: ledger.fingerprint,
            sourceCode: ledger.sourceCode,
            sourceType: ledger.sourceType,
            settlementState: ledger.settlementState,
            raw: ledger.raw,
          });
        }
        const { matches, ambiguous } = matchSettledReplacements(
          capturedOrphans.map((row) => ({
            id: row.id,
            bookedOn: row.bookedOn,
            amountCents: row.amountCents,
            currency: row.currency,
            payee: row.payee,
            memo: row.memo,
          })),
          candidates,
        );
        const replacements: Array<
          { id: string; moneybirdSettlementReplace: true } & FinancialTransactionSyncCreateInput
        > = [];
        for (const [localId, remoteId] of matches) {
          const input = candidateInputs.get(remoteId);
          if (!input) continue;
          replacements.push({
            ...input,
            id: localId,
            moneybirdSettlementReplace: true,
          });
          replacedLocalIds.add(localId);
          replacedRemoteIds.add(remoteId);
        }
        if (replacements.length > 0) {
          updated += await commitFinancialTransactionLedgerRefreshes(
            workspaceId,
            replacements,
          );
          for (const replacement of replacements) {
            console.info(
              "[moneybird-sync] settled card charge kept row=" + replacement.id + " newExternalId=" + replacement.externalId + " account=" + bankAccountId,
            );
          }
        }
        for (const [localId, candidateIds] of ambiguous) {
          keptAmbiguousLocalIds.add(localId);
          console.warn(
            "[moneybird-sync] ambiguous settled replacement; leaving row=" + localId + " unchanged account=" + bankAccountId + " candidates=" + candidateIds.join(","),
          );
        }
      }
    } else {
      for (const row of orphanRows) keptAmbiguousLocalIds.add(row.id);
    }
  }

  const deleteOrphanIds = orphanIds.filter(
    (id) => !replacedLocalIds.has(id) && !keptAmbiguousLocalIds.has(id),
  );
  if (deleteOrphanIds.length > 0) {
    removed = await commitFinancialTransactionDeletes(
      workspaceId,
      deleteOrphanIds,
    );
  }

  const refreshIdSet = new Set([...missingIds, ...staleIds]);
  for (const mutation of allMutations) {
    if (
      mutation.financialAccountId &&
      mutation.financialAccountId !== moneybirdFinancialAccountId
    ) {
      continue;
    }
    if (!refreshIdSet.has(mutation.id)) continue;
    if (replacedRemoteIds.has(mutation.id)) continue;
    const ledger = mapMoneybirdMutationToLedgerRow(mutation, account.type);
    const local = localByExternalId.get(mutation.id);
    const input: FinancialTransactionSyncCreateInput = {
      bankAccountId,
      bookedOn: ledger.bookedOn,
      amountCents: ledger.amountCents,
      currency: ledger.currency,
      payee: ledger.payee,
      counterparty: ledger.counterparty,
      memo: ledger.memo,
      balanceAfterCents: null,
      externalId: ledger.externalId,
      fingerprint: ledger.fingerprint,
      sourceCode: ledger.sourceCode,
      sourceType: ledger.sourceType,
      settlementState: ledger.settlementState,
      raw: ledger.raw,
    };
    if (local) {
      pendingUpdates.push({ id: local.id, ...input });
    } else {
      pendingInserts.push({ id: newId(), ...input });
    }
  }

  if (pendingInserts.length > 0) {
    const transferAssign = await assignTransferCategoriesOnImport(
      workspaceId,
      pendingInserts,
    );
    inserted = await commitFinancialTransactionCreates(
      workspaceId,
      pendingInserts,
    );
    duplicates += pendingInserts.length - inserted;
    // A3/A6: promote earlier half only when inserts landed + still uncategorized.
    if (
      inserted > 0 &&
      transferAssign.counterpartIdsToRecategorize.length > 0
    ) {
      const { batchUpdateTransactions, getTransactionById } = await import(
        "./finance.js"
      );
      const { recordFinancialTransactionRestSyncEvent } = await import(
        "../sync.js"
      );
      const byCategory = new Map<string, string[]>();
      for (const id of transferAssign.counterpartIdsToRecategorize) {
        const categoryId = transferAssign.transferCategoryIdByRowId.get(id);
        if (!categoryId) continue;
        const list = byCategory.get(categoryId) ?? [];
        list.push(id);
        byCategory.set(categoryId, list);
      }
      for (const [categoryId, ids] of byCategory) {
        await batchUpdateTransactions(
          workspaceId,
          ids,
          { categoryId },
          undefined,
          { onlyUncategorized: true },
        );
        for (const id of ids) {
          const row = await getTransactionById(workspaceId, id);
          if (row) {
            await recordFinancialTransactionRestSyncEvent(
              workspaceId,
              row,
              "upsert",
            );
          }
        }
      }
    }
  }
  if (pendingUpdates.length > 0) {
    updated = await commitFinancialTransactionLedgerRefreshes(
      workspaceId,
      pendingUpdates,
    );
  }

  duplicates += unchangedIds.length;

  // Align displayed balance to Moneybird's balance-sheet saldo when it differs
  // from the mutation sum (provider interest / opening differences).
  // Skip liability accounts — polarity / reporting differs from cash ledgers.
  try {
    if (account.type !== "credit_card") {
      const reported = await fetchMoneybirdReportedBalanceCents(
        client,
        moneybirdFinancialAccountId,
      );
      if (reported != null) {
        const mutationTotal = mutationSumCents(allMutations, account.type);
        const alignmentCents = reported - mutationTotal;
        const alignment = await upsertLedgerAlignmentRow({
          workspaceId,
          bankAccountId,
          moneybirdFinancialAccountId,
          alignmentCents,
          reportedBalanceCents: reported,
        });
        if (alignment === "inserted") inserted += 1;
        if (alignment === "updated") updated += 1;
        if (alignment === "removed") removed += 1;
      }
    }
  } catch (err) {
    console.warn(
      "[moneybird-sync] ledger balance alignment skipped:",
      err instanceof Error ? err.message : err,
    );
  }

  const lastSyncedAt = new Date();
  await db
    .update(bankAccounts)
    .set({ moneybirdLastSyncedAt: lastSyncedAt, updatedAt: lastSyncedAt })
    .where(
      and(
        eq(bankAccounts.workspaceId, workspaceId),
        eq(bankAccounts.id, bankAccountId),
        isNull(bankAccounts.deletedAt),
      ),
    );

  return {
    bankAccountId,
    moneybirdFinancialAccountId,
    fetched,
    inserted,
    updated,
    removed,
    duplicates,
    lastSyncedAt: lastSyncedAt.toISOString(),
  };
}
