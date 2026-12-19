/**
 * Cloud-only safety-net timer shared by every integration sync.
 *
 * Webhooks / callbacks are the primary trigger (instant); this timer only
 * catches what a provider failed to deliver. One implementation for Google
 * Calendar, bunq and Moneybird: role gate, interval env, per-target backoff
 * with jitter, and a tick that never throws.
 */

export const SYNC_BACKOFF_BASE_MS = 5 * 60_000;
export const SYNC_BACKOFF_MAX_MS = 60 * 60_000;
const JITTER_FRACTION = 0.1;

/** Integration syncs (and their timers) run on cloud-core only. */
export function isCloudCoreRole(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud";
}

/** Exponential backoff per consecutive backoff-worthy failure (5m → 60m). */
export function computeSyncBackoffMs(attempt: number): number {
  const exp = Math.max(0, Math.min(attempt - 1, 6));
  return Math.min(SYNC_BACKOFF_MAX_MS, SYNC_BACKOFF_BASE_MS * 2 ** exp);
}

export type PeriodicSyncOutcome =
  | "synced"
  | "skipped_busy"
  | "skipped_backoff"
  | "failed";

export type PeriodicSyncResult = {
  /** Log detail, e.g. `fetched=3 inserted=1`. */
  summary: string;
  lastSyncedAt?: string | null;
};

export type PeriodicSyncConfig<T> = {
  /** Log prefix, e.g. `bunq-tx-sync`. */
  name: string;
  intervalEnv: string;
  defaultMinutes: number;
  /** Stable key per target (backoff + busy tracking). */
  keyOf: (target: T) => string;
  listTargets: () => Promise<T[]>;
  /** Run one sync; `null` = target vanished (counts as failed). */
  sync: (target: T) => Promise<PeriodicSyncResult | null>;
  /** A run (webhook / manual) is already going: the tick skips this target. */
  isInFlight: (target: T) => boolean;
  /** Rate-limit / auth / 5xx errors that should back the target off. */
  isBackoffError: (error: unknown) => boolean;
};

type Seams<T> = {
  listTargets: () => Promise<T[]>;
  sync: (target: T) => Promise<PeriodicSyncResult | null>;
  now: () => number;
  random: () => number;
  log: Pick<Console, "info" | "warn" | "error">;
};

export type PeriodicSync<T> = {
  resolveIntervalMinutes(env?: NodeJS.ProcessEnv): number;
  intervalMs(env?: NodeJS.ProcessEnv): number;
  syncOne(target: T, options?: { now?: number }): Promise<PeriodicSyncOutcome>;
  runTick(): Promise<{ synced: number; skipped: number; failed: number }>;
  /** Start the interval (cloud only). Safe to call repeatedly. */
  start(env?: NodeJS.ProcessEnv): () => void;
  stop(): void;
  lastSyncedAt(key: string): string | undefined;
  configureForTests(overrides: Partial<Seams<T>>): void;
  resetForTests(): void;
};

export function createPeriodicSync<T>(config: PeriodicSyncConfig<T>): PeriodicSync<T> {
  const tag = `[${config.name}]`;
  const defaults = (): Seams<T> => ({
    listTargets: config.listTargets,
    sync: config.sync,
    now: () => Date.now(),
    random: Math.random,
    log: console,
  });
  let seams = defaults();
  let started = false;
  let firstTimer: ReturnType<typeof setTimeout> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const backoffUntilMs = new Map<string, number>();
  const backoffAttempts = new Map<string, number>();
  const lastSyncAt = new Map<string, string>();

  const jitterMs = (baseMs: number) =>
    baseMs <= 0 ? 0 : Math.floor(baseMs * JITTER_FRACTION * seams.random());

  function resolveIntervalMinutes(env: NodeJS.ProcessEnv = process.env): number {
    if (!isCloudCoreRole(env)) return 0;
    const raw = env[config.intervalEnv]?.trim();
    if (raw === undefined || raw === "") return config.defaultMinutes;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return Math.floor(parsed);
  }

  function intervalMs(env: NodeJS.ProcessEnv = process.env): number {
    const minutes = resolveIntervalMinutes(env);
    return minutes > 0 ? minutes * 60_000 : 0;
  }

  async function syncOne(
    target: T,
    options: { now?: number } = {},
  ): Promise<PeriodicSyncOutcome> {
    const key = config.keyOf(target);
    const now = options.now ?? seams.now();
    const until = backoffUntilMs.get(key) ?? 0;
    if (until > now) {
      seams.log.info(`${tag} skip ${key}: backoff until ${new Date(until).toISOString()}`);
      return "skipped_backoff";
    }
    if (config.isInFlight(target)) {
      seams.log.info(`${tag} skip ${key}: sync already in flight`);
      return "skipped_busy";
    }
    try {
      const result = await seams.sync(target);
      if (!result) {
        seams.log.warn(`${tag} target ${key} not found`);
        return "failed";
      }
      backoffUntilMs.delete(key);
      backoffAttempts.delete(key);
      const at = result.lastSyncedAt ?? new Date(now).toISOString();
      lastSyncAt.set(key, at);
      seams.log.info(`${tag} scheduled sync ok ${key} ${result.summary} lastSyncedAt=${at}`);
      return "synced";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      seams.log.error(`${tag} sync failed ${key}`, message);
      if (config.isBackoffError(error)) {
        const attempt = (backoffAttempts.get(key) ?? 0) + 1;
        backoffAttempts.set(key, attempt);
        const delay = computeSyncBackoffMs(attempt);
        backoffUntilMs.set(key, now + delay);
        seams.log.warn(
          `${tag} backing off ${key} for ${Math.round(delay / 1000)}s (attempt ${attempt})`,
        );
      }
      return "failed";
    }
  }

  async function runTick() {
    let synced = 0;
    let skipped = 0;
    let failed = 0;
    let targets: T[];
    try {
      targets = await seams.listTargets();
    } catch (error) {
      seams.log.error(
        `${tag} failed to list targets`,
        error instanceof Error ? error.message : error,
      );
      return { synced, skipped, failed: 1 };
    }
    for (const target of targets) {
      // Small spacing between targets so providers never see a stampede.
      const pause = jitterMs(2_000);
      if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
      const outcome = await syncOne(target);
      if (outcome === "synced") synced += 1;
      else if (outcome === "failed") failed += 1;
      else skipped += 1;
    }
    return { synced, skipped, failed };
  }

  function stop(): void {
    if (firstTimer) clearTimeout(firstTimer);
    if (timer) clearInterval(timer);
    firstTimer = null;
    timer = null;
    started = false;
  }

  function start(env: NodeJS.ProcessEnv = process.env): () => void {
    if (started) return stop;
    const ms = intervalMs(env);
    if (ms <= 0) {
      if (isCloudCoreRole(env)) {
        seams.log.info(`${tag} scheduler off (${config.intervalEnv}=0 or invalid)`);
      }
      return () => undefined;
    }
    started = true;
    // Defer + jitter the first run so boot is not blocked and redeploys don't align.
    const firstDelay = ms + jitterMs(ms);
    seams.log.info(
      `${tag} safety-net scheduler started (every ${resolveIntervalMinutes(env)}m, first tick in ${Math.round(firstDelay / 1000)}s)`,
    );
    const tick = () => {
      void runTick().catch((error) => {
        seams.log.error(`${tag} tick failed`, error instanceof Error ? error.message : error);
      });
    };
    firstTimer = setTimeout(() => {
      firstTimer = null;
      tick();
      timer = setInterval(tick, ms);
      timer.unref?.();
    }, firstDelay);
    firstTimer.unref?.();
    return stop;
  }

  return {
    resolveIntervalMinutes,
    intervalMs,
    syncOne,
    runTick,
    start,
    stop,
    lastSyncedAt: (key) => lastSyncAt.get(key),
    configureForTests: (overrides) => {
      seams = { ...seams, ...overrides };
    },
    resetForTests: () => {
      stop();
      backoffUntilMs.clear();
      backoffAttempts.clear();
      lastSyncAt.clear();
      seams = defaults();
    },
  };
}
