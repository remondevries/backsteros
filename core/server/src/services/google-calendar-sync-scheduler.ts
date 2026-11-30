/**
 * Cloud-only scheduled Google Calendar rolling-window sync.
 *
 * Reuses {@link syncGoogleCalendarOrThrow} (same path as Settings Sync /
 * calendar-open / webhook). Also renews watches inside that sync so channels
 * no longer depend on someone opening the desktop calendar.
 *
 * Gating:
 * - CORE_REPLICATION_ROLE must be exactly `cloud` (never local / Mac / unset)
 * - GOOGLE_CALENDAR_SYNC_INTERVAL_MINUTES: default 15 on cloud; 0 = off
 */

import { and, isNotNull, sql } from "drizzle-orm";

import type { GoogleCalendarSyncResult } from "@backsteros/contracts";

import { db } from "../db/index.js";
import { workspaceIntegrationSecrets } from "../db/schema.js";
import { GoogleCalendarApiError } from "../lib/google-calendar-client.js";
import { isCloudCoreForGoogleCalendarWatches } from "../lib/google-calendar-webhook-url.js";
import { isGoogleCalendarSyncInFlight } from "./google-calendar-sync-lock.js";
import { syncGoogleCalendarOrThrow } from "./google-calendar-settings.js";

export const GOOGLE_CALENDAR_SYNC_INTERVAL_ENV =
  "GOOGLE_CALENDAR_SYNC_INTERVAL_MINUTES" as const;

/** Default interval when role=cloud and the env var is unset. */
export const GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES = 15;

const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const JITTER_FRACTION = 0.1;

export type GoogleCalendarSyncTarget = {
  workspaceId: string;
};

type SchedulerState = {
  started: boolean;
  firstTimer: ReturnType<typeof setTimeout> | null;
  timer: ReturnType<typeof setInterval> | null;
  backoffUntilMs: Map<string, number>;
  backoffAttempts: Map<string, number>;
  lastScheduledSyncAt: Map<string, string>;
  syncImpl: typeof syncGoogleCalendarOrThrow;
  listTargetsImpl: () => Promise<GoogleCalendarSyncTarget[]>;
  now: () => number;
  random: () => number;
  log: typeof console;
};

const state: SchedulerState = {
  started: false,
  firstTimer: null,
  timer: null,
  backoffUntilMs: new Map(),
  backoffAttempts: new Map(),
  lastScheduledSyncAt: new Map(),
  syncImpl: syncGoogleCalendarOrThrow,
  listTargetsImpl: listGoogleCalendarSyncTargets,
  now: () => Date.now(),
  random: Math.random,
  log: console,
};

export function resolveGoogleCalendarSyncIntervalMinutes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!isCloudCoreForGoogleCalendarWatches(env)) return 0;
  const raw = env[GOOGLE_CALENDAR_SYNC_INTERVAL_ENV]?.trim();
  if (raw === undefined || raw === "") {
    return GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return Math.floor(parsed);
}

export function googleCalendarSyncIntervalMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const minutes = resolveGoogleCalendarSyncIntervalMinutes(env);
  if (minutes <= 0) return 0;
  return minutes * 60_000;
}

/** Rate-limit / server errors → back off the next scheduled attempt. */
export function isGoogleCalendarSyncBackoffError(error: unknown): boolean {
  if (!(error instanceof GoogleCalendarApiError)) return false;
  if (error.status === 429) return true;
  if (error.status >= 500 && error.status <= 599) return true;
  return false;
}

export function computeGoogleCalendarSyncBackoffMs(attempt: number): number {
  const exp = Math.max(0, Math.min(attempt - 1, 6));
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exp);
}

function jitterMs(baseMs: number): number {
  if (baseMs <= 0) return 0;
  return Math.floor(baseMs * JITTER_FRACTION * state.random());
}

export async function listGoogleCalendarSyncTargets(): Promise<
  GoogleCalendarSyncTarget[]
> {
  const rows = await db
    .select({
      workspaceId: workspaceIntegrationSecrets.workspaceId,
    })
    .from(workspaceIntegrationSecrets)
    .where(
      and(
        isNotNull(workspaceIntegrationSecrets.googleCalendarRefreshToken),
        sql`length(trim(${workspaceIntegrationSecrets.googleCalendarRefreshToken})) > 0`,
      ),
    );
  return rows.map((row) => ({ workspaceId: row.workspaceId }));
}

export async function syncOneGoogleCalendarTarget(
  target: GoogleCalendarSyncTarget,
  options: { now?: number } = {},
): Promise<"synced" | "skipped_busy" | "skipped_backoff" | "failed"> {
  const now = options.now ?? state.now();
  const until = state.backoffUntilMs.get(target.workspaceId) ?? 0;
  if (until > now) {
    state.log.info?.(
      `[google-calendar-sync] skip ${target.workspaceId}: backoff until ${new Date(until).toISOString()}`,
    );
    return "skipped_backoff";
  }
  if (isGoogleCalendarSyncInFlight(target.workspaceId)) {
    state.log.info?.(
      `[google-calendar-sync] skip ${target.workspaceId}: sync already in flight`,
    );
    return "skipped_busy";
  }

  try {
    const result: GoogleCalendarSyncResult = await state.syncImpl(
      target.workspaceId,
    );
    if (!result.ok) {
      state.log.warn?.(
        `[google-calendar-sync] sync reported failure ${target.workspaceId}: ${result.error ?? "unknown"}`,
      );
      return "failed";
    }
    state.backoffUntilMs.delete(target.workspaceId);
    state.backoffAttempts.delete(target.workspaceId);
    const at = result.lastSyncedAt ?? new Date(now).toISOString();
    state.lastScheduledSyncAt.set(target.workspaceId, at);
    state.log.info?.(
      `[google-calendar-sync] scheduled sync ok workspace=${target.workspaceId} upserted=${result.upserted} removed=${result.removed} lastSyncedAt=${at}`,
    );
    return "synced";
  } catch (error) {
    if (
      error instanceof GoogleCalendarApiError &&
      error.status === 409 &&
      /already in progress/i.test(error.message)
    ) {
      state.log.info?.(
        `[google-calendar-sync] skip ${target.workspaceId}: sync already in flight`,
      );
      return "skipped_busy";
    }
    const message = error instanceof Error ? error.message : String(error);
    state.log.error?.(
      `[google-calendar-sync] sync failed ${target.workspaceId}`,
      message,
    );
    if (isGoogleCalendarSyncBackoffError(error)) {
      const attempt =
        (state.backoffAttempts.get(target.workspaceId) ?? 0) + 1;
      state.backoffAttempts.set(target.workspaceId, attempt);
      const delay = computeGoogleCalendarSyncBackoffMs(attempt);
      state.backoffUntilMs.set(target.workspaceId, now + delay);
      state.log.warn?.(
        `[google-calendar-sync] backing off ${target.workspaceId} for ${Math.round(delay / 1000)}s (attempt ${attempt})`,
      );
    }
    return "failed";
  }
}

/** One scheduler tick: sync every connected Google Calendar workspace. Never throws. */
export async function runGoogleCalendarSyncTick(): Promise<{
  synced: number;
  skipped: number;
  failed: number;
}> {
  let synced = 0;
  let skipped = 0;
  let failed = 0;
  let targets: GoogleCalendarSyncTarget[] = [];
  try {
    targets = await state.listTargetsImpl();
  } catch (error) {
    state.log.error?.(
      "[google-calendar-sync] failed to list targets",
      error instanceof Error ? error.message : error,
    );
    return { synced, skipped, failed: 1 };
  }

  for (const target of targets) {
    const pause = jitterMs(2_000);
    if (pause > 0) {
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
    const outcome = await syncOneGoogleCalendarTarget(target);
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
export function startGoogleCalendarSyncScheduler(
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  if (state.started) {
    return () => stopGoogleCalendarSyncScheduler();
  }

  const intervalMs = googleCalendarSyncIntervalMs(env);
  if (intervalMs <= 0) {
    if (isCloudCoreForGoogleCalendarWatches(env)) {
      state.log.info?.(
        "[google-calendar-sync] scheduler off (GOOGLE_CALENDAR_SYNC_INTERVAL_MINUTES=0 or invalid)",
      );
    }
    return () => undefined;
  }

  state.started = true;
  const firstDelay = intervalMs + jitterMs(intervalMs);
  state.log.info?.(
    `[google-calendar-sync] scheduler started (every ${resolveGoogleCalendarSyncIntervalMinutes(env)}m, first tick in ${Math.round(firstDelay / 1000)}s)`,
  );

  const tick = () => {
    void runGoogleCalendarSyncTick().catch((error) => {
      state.log.error?.(
        "[google-calendar-sync] tick failed",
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

  return () => stopGoogleCalendarSyncScheduler();
}

export function stopGoogleCalendarSyncScheduler(): void {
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
export function configureGoogleCalendarSyncSchedulerForTests(
  overrides: Partial<{
    syncImpl: typeof syncGoogleCalendarOrThrow;
    listTargetsImpl: () => Promise<GoogleCalendarSyncTarget[]>;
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

export function resetGoogleCalendarSyncSchedulerForTests(): void {
  stopGoogleCalendarSyncScheduler();
  state.backoffUntilMs.clear();
  state.backoffAttempts.clear();
  state.lastScheduledSyncAt.clear();
  state.syncImpl = syncGoogleCalendarOrThrow;
  state.listTargetsImpl = listGoogleCalendarSyncTargets;
  state.now = () => Date.now();
  state.random = Math.random;
  state.log = console;
  state.started = false;
}

export function getLastScheduledGoogleCalendarSyncAtForTests(
  workspaceId: string,
): string | undefined {
  return state.lastScheduledSyncAt.get(workspaceId);
}
