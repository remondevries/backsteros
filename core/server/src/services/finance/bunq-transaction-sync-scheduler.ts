/**
 * Cloud-only scheduled bunq transaction fetch.
 *
 * Reuses {@link syncBankAccountFromBunq} (same path as Finance Sync / open).
 * Read-only: never creates, approves, or sends payments/proposals. Independent
 * of the stuck-approved payment sweeper and all BUNQ_PAYMENT_* flags.
 *
 * Gating:
 * - CORE_REPLICATION_ROLE must be exactly `cloud` (never local / Mac / unset)
 * - BUNQ_TRANSACTION_SYNC_INTERVAL_MINUTES: default 30 on cloud; 0 = off
 */

import type { BunqBankAccountSyncResult } from "@backsteros/contracts";

import { BunqApiError } from "../../lib/bunq-client.js";
import { isBunqTransactionSyncInFlight } from "./bunq-transaction-sync-lock.js";

export const BUNQ_TRANSACTION_SYNC_INTERVAL_ENV =
  "BUNQ_TRANSACTION_SYNC_INTERVAL_MINUTES" as const;

/** Default interval when role=cloud and the env var is unset. */
export const BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES = 30;

const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** Cap jitter so first tick / inter-account spacing stays modest. */
const JITTER_FRACTION = 0.1;

export type BunqTransactionSyncTarget = {
  workspaceId: string;
  bankAccountId: string;
};

type SyncImpl = (
  workspaceId: string,
  bankAccountId: string,
) => Promise<BunqBankAccountSyncResult | null>;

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
  listTargetsImpl: () => Promise<BunqTransactionSyncTarget[]>;
  now: () => number;
  random: () => number;
  log: typeof console;
};

/** Lazy default: keep unit tests free of DATABASE_URL / bunq client imports. */
async function defaultSyncImpl(
  workspaceId: string,
  bankAccountId: string,
): Promise<BunqBankAccountSyncResult | null> {
  const { syncBankAccountFromBunq } = await import("./bunq-sync.js");
  return syncBankAccountFromBunq(workspaceId, bankAccountId);
}

const state: SchedulerState = {
  started: false,
  firstTimer: null,
  timer: null,
  backoffUntilMs: new Map(),
  backoffAttempts: new Map(),
  lastScheduledSyncAt: new Map(),
  syncImpl: defaultSyncImpl,
  listTargetsImpl: listBunqTransactionSyncTargets,
  now: () => Date.now(),
  random: Math.random,
  log: console,
};

export function isCloudCoreForBunqTransactionSync(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud";
}

/**
 * Minutes between ticks. `0` = disabled.
 * Non-cloud roles always return 0 (never schedule on Mac / local / unset).
 */
export function resolveBunqTransactionSyncIntervalMinutes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!isCloudCoreForBunqTransactionSync(env)) return 0;
  const raw = env[BUNQ_TRANSACTION_SYNC_INTERVAL_ENV]?.trim();
  if (raw === undefined || raw === "") {
    return BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return Math.floor(parsed);
}

export function bunqTransactionSyncIntervalMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const minutes = resolveBunqTransactionSyncIntervalMinutes(env);
  if (minutes <= 0) return 0;
  return minutes * 60_000;
}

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

export function computeBunqTransactionSyncBackoffMs(attempt: number): number {
  const exp = Math.max(0, Math.min(attempt - 1, 6));
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exp);
}

function jitterMs(baseMs: number): number {
  if (baseMs <= 0) return 0;
  return Math.floor(baseMs * JITTER_FRACTION * state.random());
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

export async function syncOneBunqTransactionTarget(
  target: BunqTransactionSyncTarget,
  options: { now?: number } = {},
): Promise<"synced" | "skipped_busy" | "skipped_backoff" | "failed"> {
  const now = options.now ?? state.now();
  const until = state.backoffUntilMs.get(target.bankAccountId) ?? 0;
  if (until > now) {
    state.log.info?.(
      `[bunq-tx-sync] skip ${target.bankAccountId}: backoff until ${new Date(until).toISOString()}`,
    );
    return "skipped_backoff";
  }
  if (isBunqTransactionSyncInFlight(target.bankAccountId)) {
    state.log.info?.(
      `[bunq-tx-sync] skip ${target.bankAccountId}: sync already in flight`,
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
        `[bunq-tx-sync] bank account ${target.bankAccountId} not found`,
      );
      return "failed";
    }
    state.backoffUntilMs.delete(target.bankAccountId);
    state.backoffAttempts.delete(target.bankAccountId);
    const at = result.lastSyncedAt ?? new Date(now).toISOString();
    state.lastScheduledSyncAt.set(target.bankAccountId, at);
    state.log.info?.(
      `[bunq-tx-sync] scheduled sync ok account=${target.bankAccountId} fetched=${result.fetched} inserted=${result.inserted} lastSyncedAt=${at}`,
    );
    return "synced";
  } catch (error) {
    if (
      error instanceof BunqApiError &&
      error.code === "sync_in_progress"
    ) {
      state.log.info?.(
        `[bunq-tx-sync] skip ${target.bankAccountId}: sync already in flight`,
      );
      return "skipped_busy";
    }
    const message = error instanceof Error ? error.message : String(error);
    state.log.error?.(`[bunq-tx-sync] sync failed ${target.bankAccountId}`, message);
    if (isBunqTransactionSyncBackoffError(error)) {
      const attempt =
        (state.backoffAttempts.get(target.bankAccountId) ?? 0) + 1;
      state.backoffAttempts.set(target.bankAccountId, attempt);
      const delay = computeBunqTransactionSyncBackoffMs(attempt);
      state.backoffUntilMs.set(target.bankAccountId, now + delay);
      state.log.warn?.(
        `[bunq-tx-sync] backing off ${target.bankAccountId} for ${Math.round(delay / 1000)}s (attempt ${attempt})`,
      );
    }
    return "failed";
  }
}

/** One scheduler tick: sync every connected bunq-personal account. Never throws. */
export async function runBunqTransactionSyncTick(): Promise<{
  synced: number;
  skipped: number;
  failed: number;
}> {
  let synced = 0;
  let skipped = 0;
  let failed = 0;
  let targets: BunqTransactionSyncTarget[] = [];
  try {
    targets = await state.listTargetsImpl();
  } catch (error) {
    state.log.error?.(
      "[bunq-tx-sync] failed to list targets",
      error instanceof Error ? error.message : error,
    );
    return { synced, skipped, failed: 1 };
  }

  for (const target of targets) {
    // Small inter-account jitter to avoid stampedes on bunq.
    const pause = jitterMs(2_000);
    if (pause > 0) {
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
    const outcome = await syncOneBunqTransactionTarget(target);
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
export function startBunqTransactionSyncScheduler(
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  if (state.started) {
    return () => stopBunqTransactionSyncScheduler();
  }

  const intervalMs = bunqTransactionSyncIntervalMs(env);
  if (intervalMs <= 0) {
    if (isCloudCoreForBunqTransactionSync(env)) {
      state.log.info?.(
        "[bunq-tx-sync] scheduler off (BUNQ_TRANSACTION_SYNC_INTERVAL_MINUTES=0 or invalid)",
      );
    }
    return () => undefined;
  }

  state.started = true;
  const firstDelay = intervalMs + jitterMs(intervalMs);
  state.log.info?.(
    `[bunq-tx-sync] scheduler started (every ${resolveBunqTransactionSyncIntervalMinutes(env)}m, first tick in ${Math.round(firstDelay / 1000)}s)`,
  );

  const tick = () => {
    void runBunqTransactionSyncTick().catch((error) => {
      state.log.error?.(
        "[bunq-tx-sync] tick failed",
        error instanceof Error ? error.message : error,
      );
    });
  };

  // Defer the first run so boot is not blocked; add jitter so redeploys do not align.
  state.firstTimer = setTimeout(() => {
    state.firstTimer = null;
    tick();
    state.timer = setInterval(tick, intervalMs);
    state.timer.unref?.();
  }, firstDelay);
  state.firstTimer.unref?.();

  return () => stopBunqTransactionSyncScheduler();
}

export function stopBunqTransactionSyncScheduler(): void {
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
export function configureBunqTransactionSyncSchedulerForTests(
  overrides: Partial<{
    syncImpl: SyncImpl;
    listTargetsImpl: () => Promise<BunqTransactionSyncTarget[]>;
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

export function resetBunqTransactionSyncSchedulerForTests(): void {
  stopBunqTransactionSyncScheduler();
  state.backoffUntilMs.clear();
  state.backoffAttempts.clear();
  state.lastScheduledSyncAt.clear();
  state.syncImpl = defaultSyncImpl;
  state.listTargetsImpl = listBunqTransactionSyncTargets;
  state.now = () => Date.now();
  state.random = Math.random;
  state.log = console;
  state.started = false;
}

export function getLastScheduledBunqTransactionSyncAtForTests(
  bankAccountId: string,
): string | undefined {
  return state.lastScheduledSyncAt.get(bankAccountId);
}
