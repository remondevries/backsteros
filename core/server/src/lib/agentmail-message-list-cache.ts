/**
 * Process-local stale-while-revalidate cache for AgentMail inbox lists.
 * Avoids blocking GET /api/v1/email/messages on a full mailbox round-trip when
 * a prior list for the workspace is still warm. No DB table — cold start after
 * process restart still hits AgentMail once.
 *
 * Mutations (read/unread, triage, send, webhook, …) must call
 * `invalidateAgentMailMessageListCache` so a background refresh that started
 * before the mutation cannot write stale data back (generation guard).
 */

const LIST_TTL_MS = 5 * 60_000;
const LIST_MAX_ENTRIES = 32;

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
  /** Workspace generation at write time — rejected if invalidate bumped since. */
  generation: number;
};

const listCache = new Map<string, CacheEntry<unknown>>();
/** In-flight background refreshes so concurrent readers share one AgentMail pull. */
const refreshInFlight = new Map<string, Promise<unknown>>();
/** Per-workspace generation; bumped on every invalidate for that workspace. */
const generationByWorkspace = new Map<string, number>();

export type AgentMailListCacheMode = "exclude" | "only";

const ALL_MODES: readonly AgentMailListCacheMode[] = ["exclude", "only"];

function cacheKey(
  workspaceId: string,
  mode: AgentMailListCacheMode,
): string {
  return `${workspaceId.trim()}\0${mode}`;
}

function workspaceKey(workspaceId: string): string {
  return workspaceId.trim();
}

export function getAgentMailMessageListCacheGeneration(
  workspaceId: string,
): number {
  return generationByWorkspace.get(workspaceKey(workspaceId)) ?? 0;
}

function bumpGeneration(workspaceId: string): number {
  const key = workspaceKey(workspaceId);
  const next = (generationByWorkspace.get(key) ?? 0) + 1;
  generationByWorkspace.set(key, next);
  return next;
}

function evictExpired(now = Date.now()): void {
  for (const [key, entry] of listCache) {
    if (entry.expiresAt <= now) listCache.delete(key);
  }
  while (listCache.size > LIST_MAX_ENTRIES) {
    const oldest = listCache.keys().next().value;
    if (oldest == null) break;
    listCache.delete(oldest);
  }
}

export function peekAgentMailMessageListCache<T>(
  workspaceId: string,
  mode: AgentMailListCacheMode = "exclude",
): T | null {
  const key = cacheKey(workspaceId, mode);
  const entry = listCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    listCache.delete(key);
    return null;
  }
  return entry.value as T;
}

/**
 * Write a list payload. When `generation` is provided, the write is ignored if
 * the workspace was invalidated since that generation was captured.
 * Returns whether the value was stored.
 */
export function writeAgentMailMessageListCache<T>(
  workspaceId: string,
  mode: AgentMailListCacheMode,
  value: T,
  generation?: number,
): boolean {
  const current = getAgentMailMessageListCacheGeneration(workspaceId);
  if (generation !== undefined && generation !== current) {
    return false;
  }
  const key = cacheKey(workspaceId, mode);
  listCache.set(key, {
    value,
    expiresAt: Date.now() + LIST_TTL_MS,
    generation: current,
  });
  evictExpired();
  return true;
}

/**
 * Drop cached lists for a workspace (every mode) and bump generation so
 * in-flight refreshes cannot repopulate with pre-mutation data.
 * `mode` is accepted for call-site compatibility but all modes are cleared.
 */
export function invalidateAgentMailMessageListCache(
  workspaceId: string,
  _mode?: AgentMailListCacheMode,
): void {
  const workspace = workspaceKey(workspaceId);
  if (!workspace) return;
  bumpGeneration(workspace);
  for (const listMode of ALL_MODES) {
    listCache.delete(cacheKey(workspace, listMode));
    refreshInFlight.delete(cacheKey(workspace, listMode));
  }
  // Also clear any unexpected keys for this workspace.
  const prefix = `${workspace}\0`;
  for (const key of listCache.keys()) {
    if (key.startsWith(prefix)) listCache.delete(key);
  }
  for (const key of refreshInFlight.keys()) {
    if (key.startsWith(prefix)) refreshInFlight.delete(key);
  }
}

/**
 * Return cached list immediately when present; always refresh in the background
 * (or await the first fetch when cold). `fetchFresh` must not read this cache.
 */
export async function listWithAgentMailMessageListCache<T>(input: {
  workspaceId: string;
  mode: AgentMailListCacheMode;
  fetchFresh: () => Promise<T>;
}): Promise<T> {
  const { workspaceId, mode, fetchFresh } = input;
  const cached = peekAgentMailMessageListCache<T>(workspaceId, mode);
  if (cached) {
    const key = cacheKey(workspaceId, mode);
    if (!refreshInFlight.has(key)) {
      const generation = getAgentMailMessageListCacheGeneration(workspaceId);
      const pending = fetchFresh()
        .then((fresh) => {
          writeAgentMailMessageListCache(
            workspaceId,
            mode,
            fresh,
            generation,
          );
          return fresh;
        })
        .catch(() => cached)
        .finally(() => {
          refreshInFlight.delete(key);
        });
      refreshInFlight.set(key, pending);
    }
    return cached;
  }

  const generation = getAgentMailMessageListCacheGeneration(workspaceId);
  const fresh = await fetchFresh();
  writeAgentMailMessageListCache(workspaceId, mode, fresh, generation);
  return fresh;
}

/** Test helper. */
export function clearAgentMailMessageListCache(): void {
  listCache.clear();
  refreshInFlight.clear();
  generationByWorkspace.clear();
}
