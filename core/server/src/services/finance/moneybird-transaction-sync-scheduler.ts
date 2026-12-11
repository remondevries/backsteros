/**
 * Cloud-only scheduled Moneybird financial-mutation fetch.
 *
 * Reuses {@link syncBankAccountFromMoneybird} (same path as Finance Sync).
 * Independent of the bunq transaction sync scheduler — do not couple them.
 *
 * Gating:
 * - CORE_REPLICATION_ROLE must be exactly `cloud` (never local / Mac / unset)
 * - MONEYBIRD_TRANSACTION_SYNC_INTERVAL_MINUTES: default 30 on cloud; 0 = off
 */

import type { MoneybirdBankAccountSyncResult } from "@backsteros/contracts";

import { MoneybirdApiError } from "../../lib/moneybird-client.js";
import { isMoneybirdTransactionSyncInFlight } from "./moneybird-transaction-sync-lock.js";

export const MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV =
  "MONEYBIRD_TRANSACTION_SYNC_INTERVAL_MINUTES" as const;

/** Default interval when role=cloud and the env var is unset. */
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

const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** Cap jitter so first tick / inter-account spacing stays modest. */
const JITTER_FRACTION = 0.1;

export type MoneybirdTransactionSyncTarget = {
  workspaceId: string;
  bankAccountId: string;
};

type SyncImpl = (
  workspaceId: string,
  bankAccountId: string,
) => Promise<MoneybirdBankAccountSyncResult | null>;

type SchedulerState = {
  started: boolean;
  firstTimer: ReturnType<typeof setTimeout> | null;
  timer: ReturnType<typeof setInterval> | null;
  /** Per bank-account backoff-until epoch ms. */
  backoffUntilMs: Map<string, number>;
  /** Per bank-account consecutive backoff-worthy failures. */
  backoffAttempts: Map<string, number>;
  /** Last successful scheduled sync ISO time (in-process; logged only). */
  lastScheduledSyncAt: Map<string, string>;
  /** Injected sync for tests. */
  syncImpl: SyncImpl;
  /** Injected target listing for tests. */
  listTargetsImpl: () => Promise<MoneybirdTransactionSyncTarget[]>;
  now: () => number;
  random: () => number;
  log: typeof console;
};

/** Lazy default: keep unit tests free of DATABASE_URL / Moneybird client imports. */
async function defaultSyncImpl(
  workspaceId: string,
  bankAccountId: string,
): Promise<MoneybirdBankAccountSyncResult | null> {
  const { syncBankAccountFromMoneybird } = await import("./moneybird-sync.js");
  return syncBankAccountFromMoneybird(workspaceId, bankAccountId);
}

const state: SchedulerState = {
  started: false,
  firstTimer: null,
  timer: null,
  backoffUntilMs: new Map(),
  backoffAttempts: new Map(),
  lastScheduledSyncAt: new Map(),
  syncImpl: defaultSyncImpl,
  listTargetsImpl: listMoneybirdTransactionSyncTargets,
  now: () => Date.now(),
  random: Math.random,
  log: console,
};

export function isCloudCoreForMoneybirdTransactionSync(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud";
}

/**
 * Minutes between ticks. `0` = disabled.
 * Non-cloud roles always return 0 (never schedule on Mac / local / unset).
 */
export function resolveMoneybirdTransactionSyncIntervalMinutes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!isCloudCoreForMoneybirdTransactionSync(env)) return 0;
  const raw = env[MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV]?.trim();
  if (raw === undefined || raw === "") {
    return MONEYBIRD_TRANSACTION_SYNC_DEFAULT_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return Math.floor(parsed);
}

export function moneybirdTransactionSyncIntervalMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const minutes = resolveMoneybirdTransactionSyncIntervalMinutes(env);
  if (minutes <= 0) return 0;
  return minutes * 60_000;
}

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

export function computeMoneybirdTransactionSyncBackoffMs(
  attempt: number,
): number {
  const exp = Math.max(0, Math.min(attempt - 1, 6));
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exp);
}

function jitterMs(baseMs: number): number {
  if (baseMs <= 0) return 0;
  return Math.floor(baseMs * JITTER_FRACTION * state.random());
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
      state.log.warn?.(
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
    state.log.info?.(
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

export async function syncOneMoneybirdTransactionTarget(
  target: MoneybirdTransactionSyncTarget,
  options: { now?: number } = {},
): Promise<"synced" | "skipped_busy" | "skipped_backoff" | "failed"> {
  const now = options.now ?? state.now();
  const until = state.backoffUntilMs.get(target.bankAccountId) ?? 0;
  if (until > now) {
    state.log.info?.(
      `[moneybird-tx-sync] skip ${target.bankAccountId}: backoff until ${new Date(until).toISOString()}`,
    );
    return "skipped_backoff";
  }
  if (isMoneybirdTransactionSyncInFlight(target.bankAccountId)) {
    state.log.info?.(
      `[moneybird-tx-sync] skip ${target.bankAccountId}: sync already in flight`,
    );
    return "skipped_busy";
  }

  try {
    const result = await state.syncImpl(
      target.workspaceId,
      target.bankAccountId,
    );
    if (!result) {
      state.log.warn?.(
        `[moneybird-tx-sync] bank account ${target.bankAccountId} not found`,
      );
      return "failed";
    }
    state.backoffUntilMs.delete(target.bankAccountId);
    state.backoffAttempts.delete(target.bankAccountId);
    const at = result.lastSyncedAt ?? new Date(now).toISOString();
    state.lastScheduledSyncAt.set(target.bankAccountId, at);
    state.log.info?.(
      `[moneybird-tx-sync] scheduled sync ok account=${target.bankAccountId} fetched=${result.fetched} inserted=${result.inserted} lastSyncedAt=${at}`,
    );
    return "synced";
  } catch (error) {
    if (
      error instanceof MoneybirdApiError &&
      error.code === "sync_in_progress"
    ) {
      state.log.info?.(
        `[moneybird-tx-sync] skip ${target.bankAccountId}: sync already in flight`,
      );
      return "skipped_busy";
    }
    const message = error instanceof Error ? error.message : String(error);
    state.log.error?.(
      `[moneybird-tx-sync] sync failed ${target.bankAccountId}`,
      message,
    );
    if (isMoneybirdTransactionSyncBackoffError(error)) {
      const attempt =
        (state.backoffAttempts.get(target.bankAccountId) ?? 0) + 1;
      state.backoffAttempts.set(target.bankAccountId, attempt);
      const delay = computeMoneybirdTransactionSyncBackoffMs(attempt);
      state.backoffUntilMs.set(target.bankAccountId, now + delay);
      state.log.warn?.(
        `[moneybird-tx-sync] backing off ${target.bankAccountId} for ${Math.round(delay / 1000)}s (attempt ${attempt})`,
      );
    }
    return "failed";
  }
}

/** One scheduler tick: sync every Moneybird-linked bank account. Never throws. */
export async function runMoneybirdTransactionSyncTick(): Promise<{
  synced: number;
  skipped: number;
  failed: number;
}> {
  let synced = 0;
  let skipped = 0;
  let failed = 0;
  let targets: MoneybirdTransactionSyncTarget[] = [];
  try {
    targets = await state.listTargetsImpl();
  } catch (error) {
    state.log.error?.(
      "[moneybird-tx-sync] failed to list targets",
      error instanceof Error ? error.message : error,
    );
    return { synced, skipped, failed: 1 };
  }

  for (const target of targets) {
    const pause = jitterMs(2_000);
    if (pause > 0) {
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
    const outcome = await syncOneMoneybirdTransactionTarget(target);
    if (outcome === "synced") synced += 1;
    else if (outcome === "failed") failed += 1;
    else skipped += 1;
  }
  return { synced, skipped, failed };
}

/**
 * Start the cloud-only interval. Safe to call repeatedly.
 * Returns a stop function (no-op when the scheduler did not start).
 */
export function startMoneybirdTransactionSyncScheduler(
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  if (state.started) {
    return () => stopMoneybirdTransactionSyncScheduler();
  }

  const intervalMs = moneybirdTransactionSyncIntervalMs(env);
  if (intervalMs <= 0) {
    if (isCloudCoreForMoneybirdTransactionSync(env)) {
      state.log.info?.(
        "[moneybird-tx-sync] scheduler off (MONEYBIRD_TRANSACTION_SYNC_INTERVAL_MINUTES=0 or invalid)",
      );
    }
    return () => undefined;
  }

  state.started = true;
  const firstDelay = intervalMs + jitterMs(intervalMs);
  state.log.info?.(
    `[moneybird-tx-sync] scheduler started (every ${resolveMoneybirdTransactionSyncIntervalMinutes(env)}m, first tick in ${Math.round(firstDelay / 1000)}s)`,
  );

  // Link known business ledgers immediately so ING Business is not waiting
  // on the first deferred tick to receive moneybirdFinancialAccountId.
  void ensureKnownMoneybirdFinancialAccountLinks().catch((error) => {
    state.log.error?.(
      "[moneybird-tx-sync] failed to ensure known financial account links",
      error instanceof Error ? error.message : error,
    );
  });

  const tick = () => {
    void runMoneybirdTransactionSyncTick().catch((error) => {
      state.log.error?.(
        "[moneybird-tx-sync] tick failed",
        error instanceof Error ? error.message : error,
      );
    });
  };

  state.firstTimer = setTimeout(() => {
    state.firstTimer = null;
    tick();
    state.timer = setInterval(tick, intervalMs);
    state.timer.unref?.();
  }, firstDelay);
  state.firstTimer.unref?.();

  return () => stopMoneybirdTransactionSyncScheduler();
}

export function stopMoneybirdTransactionSyncScheduler(): void {
  if (state.firstTimer) {
    clearTimeout(state.firstTimer);
    state.firstTimer = null;
  }
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  state.started = false;
}

/** Test seams. */
export function configureMoneybirdTransactionSyncSchedulerForTests(
  overrides: Partial<{
    syncImpl: SyncImpl;
    listTargetsImpl: () => Promise<MoneybirdTransactionSyncTarget[]>;
    now: () => number;
    random: () => number;
    log: Pick<Console, "info" | "warn" | "error">;
  }>,
): void {
  if (overrides.syncImpl) state.syncImpl = overrides.syncImpl;
  if (overrides.listTargetsImpl) state.listTargetsImpl = overrides.listTargetsImpl;
  if (overrides.now) state.now = overrides.now;
  if (overrides.random) state.random = overrides.random;
  if (overrides.log) state.log = overrides.log as typeof console;
}

export function resetMoneybirdTransactionSyncSchedulerForTests(): void {
  stopMoneybirdTransactionSyncScheduler();
  state.backoffUntilMs.clear();
  state.backoffAttempts.clear();
  state.lastScheduledSyncAt.clear();
  state.syncImpl = defaultSyncImpl;
  state.listTargetsImpl = listMoneybirdTransactionSyncTargets;
  state.now = () => Date.now();
  state.random = Math.random;
  state.log = console;
  state.started = false;
}

export function getLastScheduledMoneybirdTransactionSyncAtForTests(
  bankAccountId: string,
): string | undefined {
  return state.lastScheduledSyncAt.get(bankAccountId);
}
