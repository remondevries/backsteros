import { and, eq, sql } from "drizzle-orm";

import { db } from "../../db/index.js";
import {
  coreSyncEventReplicationState,
  mutationReceipts,
} from "../../db/schema.js";
import {
  SYNC_ENTITIES,
  SYNC_OPERATIONS,
  type SyncEntity,
  type SyncOperation,
} from "../../lib/sync-constants.js";
import { appendOpsLog } from "../../lib/ops-log-buffer.js";
import { applySyncChange, type SyncChange } from "../sync.js";
import { isSoftDeletePayload } from "../sync/payload-mappers.js";
import { replicatedTablesForEntity } from "./entity-tables.js";
import {
  getWorkspaceLastSyncId,
  listSyncEventsAfter,
  type SyncEventRow,
} from "../sync-log.js";
import {
  getCoreReplicationConfig,
  getPendingSyncEventPullAck,
  isSyncEventPullEnabled,
  syncPendingAckWithState,
} from "./config.js";
import {
  formatPendingUnpushedSummary,
  getPendingUnpushedState,
  shouldPauseSyncEventPull,
  type PendingUnpushedState,
} from "./pending-unpushed-state.js";
import {
  resolvePeerEventUpdatedAt,
  shouldSkipPeerEventAsStale,
} from "./peer-sync-event-apply.js";

const PAGE_SIZE = 100;
const DEFAULT_TIMEOUT_MS = 120_000;

let loggedPendingPullPause = false;
let loggedPendingInspectFail = false;
let loggedNoWorkspaceIds = false;

export function resetPendingPullPauseLogForTests(): void {
  loggedPendingPullPause = false;
  loggedPendingInspectFail = false;
  loggedNoWorkspaceIds = false;
}

export type PullPeerSyncEventsHooks = {
  getPendingUnpushedState?: () => Promise<PendingUnpushedState>;
  pullWorkspaceSyncEvents?: (
    workspaceId: string,
  ) => Promise<{
    applied: number;
    duplicate: number;
    skipped: number;
    peerMissing?: boolean;
    resyncNeeded?: boolean;
    peerLastSyncId?: number;
    stuck?: { cursor: number; entity: string; entityId: string; error: string };
  }>;
  /** Override for tests — default starts snapshot bootstrap (pull-only cursors). */
  beginSyncEventResync?: (
    workspaceId: string,
    options?: { peerLastSyncId?: number | null },
  ) => Promise<void>;
};

type DbExecutor = Pick<typeof db, "select" | "insert" | "update" | "delete">;

function replicationHeaders(secret: string): HeadersInit {
  return {
    Authorization: `Bearer ${secret}`,
    "Content-Type": "application/json",
  };
}

function replicationWorkspaceIds(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env.CORE_REPLICATION_WORKSPACE_IDS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

export async function getSyncEventPullCursor(
  workspaceId: string,
): Promise<number> {
  const [row] = await db
    .select()
    .from(coreSyncEventReplicationState)
    .where(eq(coreSyncEventReplicationState.workspaceId, workspaceId))
    .limit(1);
  return row?.afterCursor ?? 0;
}

export async function setSyncEventPullCursor(
  workspaceId: string,
  afterCursor: number,
): Promise<void> {
  const existing = await getSyncEventPullCursor(workspaceId);
  if (afterCursor < existing) return;

  await db
    .insert(coreSyncEventReplicationState)
    .values({
      workspaceId,
      afterCursor,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: coreSyncEventReplicationState.workspaceId,
      set: {
        afterCursor,
        updatedAt: new Date(),
      },
    });
}

/**
 * True when our pull cursor is past the peer's newest event for the workspace.
 * The feed then returns zero events forever (cursor > every remaining row), so
 * the replica looks "caught up" while silently missing everything the peer
 * logs from now on — typical after a peer DB restore / log truncation. The
 * peer only reports `last_sync_id > 0` when it still has events, so a fully
 * pruned log (0) is not treated as a regression (serial cursors keep rising).
 */
export function syncEventPullCursorAheadOfPeer(
  afterCursor: number,
  peerLastSyncId: number | null | undefined,
): boolean {
  if (typeof peerLastSyncId !== "number" || !Number.isFinite(peerLastSyncId)) {
    return false;
  }
  return peerLastSyncId > 0 && afterCursor > peerLastSyncId;
}

/**
 * Empty feeds while behind must persist this many consecutive pull ticks
 * before we declare a stall and resync. A single empty page mid catch-up is
 * not enough (and a large backlog that still returns events is never a stall).
 */
export const SYNC_EVENT_STALLED_BEHIND_TICKS = 3;

export type SyncEventPullLag = "none" | "stalled_behind";

/**
 * Cursor BEHIND the peer tip with an empty feed (`last_sync_id > after` and
 * zero events). A large backlog that still returns events is `none` — replay
 * page by page. The ahead-of-peer path is {@link syncEventPullCursorAheadOfPeer}.
 */
export function classifySyncEventPullLag(input: {
  after: number;
  peerLastSyncId: number | null | undefined;
  eventsReturned: number;
}): SyncEventPullLag {
  const { after, peerLastSyncId, eventsReturned } = input;
  if (typeof peerLastSyncId !== "number" || !Number.isFinite(peerLastSyncId)) {
    return "none";
  }
  if (peerLastSyncId <= after) return "none";
  if (eventsReturned === 0) return "stalled_behind";
  return "none";
}

/** Per-workspace consecutive empty-behind ticks (process-local). */
const emptyBehindTicksByWorkspace = new Map<string, number>();

export function resetEmptyBehindTicksForTests(): void {
  emptyBehindTicksByWorkspace.clear();
}

/**
 * Record one empty-behind observation for this workspace pull tick.
 * Returns true once {@link SYNC_EVENT_STALLED_BEHIND_TICKS} consecutive ticks
 * have seen an empty feed while the peer tip is ahead.
 */
export function noteEmptyBehindTick(
  workspaceId: string,
  options: { requiredTicks?: number } = {},
): boolean {
  const required = options.requiredTicks ?? SYNC_EVENT_STALLED_BEHIND_TICKS;
  const next = (emptyBehindTicksByWorkspace.get(workspaceId) ?? 0) + 1;
  emptyBehindTicksByWorkspace.set(workspaceId, next);
  if (next >= required) {
    emptyBehindTicksByWorkspace.set(workspaceId, 0);
    return true;
  }
  return false;
}

export function clearEmptyBehindTicks(workspaceId: string): void {
  emptyBehindTicksByWorkspace.delete(workspaceId);
}

export type SyncEventsFeedResponse = {
  workspace_id: string;
  after: number;
  last_sync_id: number;
  events: Array<{
    cursor: number;
    mutation_id: string;
    device_id: string | null;
    entity: string;
    entity_id: string;
    operation: string;
    payload: Record<string, unknown>;
    created_at: string;
  }>;
  has_more: boolean;
  /** Peer cursor is behind a gap in the remaining log — full resync required. */
  resync_needed?: boolean;
};

/** Serve ordered sync_events after a cursor (leader / peer delta feed). */
export async function buildSyncEventsFeed(input: {
  workspaceId: string;
  afterCursor: number;
  limit?: number;
}): Promise<SyncEventsFeedResponse> {
  const limit = Math.min(Math.max(input.limit ?? PAGE_SIZE, 1), 500);
  const {
    getOldestSyncEventCursor,
    recordSyncEventFeedConsumerCursor,
    syncEventsCursorNeedsResync,
  } = await import("../sync/sync-events-retention.js");

  const lastSyncId = await getWorkspaceLastSyncId(input.workspaceId);
  const oldest = await getOldestSyncEventCursor(input.workspaceId);
  if (syncEventsCursorNeedsResync(input.afterCursor, oldest)) {
    return {
      workspace_id: input.workspaceId,
      after: input.afterCursor,
      last_sync_id: lastSyncId,
      events: [],
      has_more: false,
      resync_needed: true,
    };
  }

  const rows = await listSyncEventsAfter({
    workspaceId: input.workspaceId,
    afterCursor: input.afterCursor,
    limit,
  });

  // Advance watermark only after a contiguous feed read, capped at newest
  // cursor on this core — never trust a peer `after` past our log tip.
  await recordSyncEventFeedConsumerCursor(
    input.workspaceId,
    input.afterCursor,
    lastSyncId,
  );

  return {
    workspace_id: input.workspaceId,
    after: input.afterCursor,
    last_sync_id: lastSyncId,
    events: rows.map((row) => ({
      cursor: row.cursor,
      mutation_id: row.mutationId,
      device_id: row.deviceId,
      entity: row.entity,
      entity_id: row.entityId,
      operation: row.operation,
      payload: row.payload,
      created_at: row.createdAt.toISOString(),
    })),
    has_more: rows.length >= limit,
  };
}

function parseSyncEntity(value: string): SyncEntity | null {
  return (SYNC_ENTITIES as readonly string[]).includes(value)
    ? (value as SyncEntity)
    : null;
}

function parseSyncOperation(value: string): SyncOperation | null {
  return (SYNC_OPERATIONS as readonly string[]).includes(value)
    ? (value as SyncOperation)
    : null;
}

export async function readLocalEntityUpdatedAt(
  workspaceId: string,
  entity: SyncEntity,
  entityId: string,
  executor: SqlExecutor,
): Promise<Date | null> {
  const target = await peerTimestampTarget(entity, executor);
  if (!target) return null;
  const key = target.byWorkspace ? workspaceId : entityId;
  const rows = (await executor.execute(
    sql`SELECT updated_at FROM ${sql.identifier(target.table)} WHERE workspace_id = ${workspaceId} AND ${sql.identifier(target.keyColumn)} = ${key} LIMIT 1`,
  )) as unknown as { updated_at: Date | string | null }[];
  const raw = rows[0]?.updated_at;
  return raw == null ? null : new Date(raw);
}

/**
 * After peer apply, force the row time back to the event's updated_at for
 * entities that stamp `now` inside their service writers (OS-49).
 */
export async function stampPeerEntityUpdatedAt(
  workspaceId: string,
  entity: SyncEntity,
  entityId: string,
  updatedAt: Date,
  executor: SqlExecutor,
): Promise<void> {
  const target = await peerTimestampTarget(entity, executor);
  if (!target) return;
  const key = target.byWorkspace ? workspaceId : entityId;
  await executor.execute(
    sql`UPDATE ${sql.identifier(target.table)} SET updated_at = ${updatedAt.toISOString()}::timestamptz WHERE workspace_id = ${workspaceId} AND ${sql.identifier(target.keyColumn)} = ${key}`,
  );
}

/** The entity's own table among its replication tables (meeting → meetings). */
export function primaryTableForEntity(entity: string): string | null {
  const plural = entity.endsWith("y")
    ? entity.slice(0, -1) + "ies"
    : entity + "s";
  const tables = replicatedTablesForEntity(entity) as readonly string[];
  return (
    tables.find((table) => table === plural || table === entity) ??
    // api_key → api_keys, space_site_key → space_site_keys
    tables.find((table) => table === entity + "s") ??
    null
  );
}

type PeerTimestampTarget = {
  table: string;
  keyColumn: "id" | "workspace_id";
  byWorkspace: boolean;
};

const peerTimestampTargets = new Map<string, PeerTimestampTarget | null>();

/** Resolve the timestamped primary row; entities without updated_at are unchanged. */
export async function peerTimestampTarget(
  entity: string,
  executor: Pick<typeof db, "execute">,
): Promise<PeerTimestampTarget | null> {
  const table = primaryTableForEntity(entity);
  if (!table) return null;
  if (peerTimestampTargets.has(entity)) {
    return peerTimestampTargets.get(entity) ?? null;
  }
  const rows = (await executor.execute(
    sql`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${table} AND column_name IN ('id', 'workspace_id', 'updated_at')`,
  )) as unknown as { column_name: string }[];
  const columns = new Set(rows.map((row) => row.column_name));
  let target: PeerTimestampTarget | null = null;
  if (columns.has("workspace_id") && columns.has("updated_at")) {
    if (columns.has("id")) {
      target = { table, keyColumn: "id", byWorkspace: false };
    } else if (entity === "workspace_setting") {
      target = { table, keyColumn: "workspace_id", byWorkspace: true };
    }
  }
  peerTimestampTargets.set(entity, target);
  return target;
}

const softDeleteTables = new Map<string, boolean>();

type SqlExecutor = Pick<typeof db, "execute">;

async function tableHasSoftDelete(
  table: string,
  executor: SqlExecutor,
): Promise<boolean> {
  const known = softDeleteTables.get(table);
  if (known !== undefined) return known;
  const rows = await executor.execute(
    sql`SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${table} AND column_name IN ('deleted_at', 'workspace_id') HAVING count(*) = 2`,
  );
  const has = (rows as unknown as unknown[]).length > 0;
  softDeleteTables.set(table, has);
  return has;
}

/**
 * The peer still has a row this core soft-deleted, and its write is newer
 * than that delete: clear deleted_at so the apply updates the row instead of
 * inserting a second one with the same id (primary key clash that stalls the
 * ordered feed). A local delete newer than the peer's write stays deleted.
 */
async function revivePeerTargetRow(
  workspaceId: string,
  entity: string,
  entityId: string,
  eventUpdatedAt: Date,
  executor: SqlExecutor,
): Promise<"revived" | "deleted_later_here" | "none"> {
  const table = primaryTableForEntity(entity);
  if (!table || !(await tableHasSoftDelete(table, executor))) return "none";
  const rows = (await executor.execute(
    sql`SELECT deleted_at FROM ${sql.identifier(table)} WHERE workspace_id = ${workspaceId} AND id = ${entityId} AND deleted_at IS NOT NULL LIMIT 1`,
  )) as unknown as { deleted_at: Date | string }[];
  const deletedAt = rows[0]?.deleted_at;
  if (!deletedAt) return "none";
  if (new Date(deletedAt).getTime() > eventUpdatedAt.getTime()) {
    return "deleted_later_here";
  }
  await executor.execute(
    sql`UPDATE ${sql.identifier(table)} SET deleted_at = NULL WHERE workspace_id = ${workspaceId} AND id = ${entityId}`,
  );
  return "revived";
}

/**
 * Apply one peer sync_event locally without appending to this core's
 * sync_events (avoids forking the serial clock). Same mutation_id claims a
 * receipt so PowerSync/REST retries with that id do not double-apply.
 *
 * OS-49 / OS-42: keeps the event's own updated_at, skips events older than the
 * local row, skips vault side effects on projects, skips task activity /
 * auto-timer side effects, and does not freshen timestamps so table LWW will
 * not push stale values back to the peer.
 */
export async function applyPeerSyncEvent(
  workspaceId: string,
  event: SyncEventRow,
): Promise<"applied" | "duplicate" | "skipped"> {
  const entity = parseSyncEntity(event.entity);
  const operation = parseSyncOperation(event.operation);
  if (!entity || !operation) {
    return "skipped";
  }

  const eventUpdatedAt = resolvePeerEventUpdatedAt({
    payload: event.payload ?? {},
    createdAt: event.createdAt,
  });

  const change: SyncChange = {
    entity,
    entity_id: event.entityId,
    operation,
    payload: event.payload,
    updated_at: eventUpdatedAt.getTime(),
  };

  return db.transaction(async (tx) => {
    const [receipt] = await tx
      .insert(mutationReceipts)
      .values({
        workspaceId,
        mutationId: event.mutationId,
        deviceId: event.deviceId ?? "peer",
      })
      .onConflictDoNothing()
      .returning({ mutationId: mutationReceipts.mutationId });

    if (!receipt) {
      return "duplicate";
    }

    const localUpdatedAt = await readLocalEntityUpdatedAt(
      workspaceId,
      entity,
      event.entityId,
      tx,
    );
    if (shouldSkipPeerEventAsStale(eventUpdatedAt, localUpdatedAt)) {
      await tx
        .update(mutationReceipts)
        .set({
          result: {
            accepted: true,
            skipped: "stale_peer_event",
            source: "peer_sync_event",
            peer_cursor: event.cursor,
            event_updated_at: eventUpdatedAt.toISOString(),
            local_updated_at: localUpdatedAt?.toISOString() ?? null,
          },
        })
        .where(
          and(
            eq(mutationReceipts.workspaceId, workspaceId),
            eq(mutationReceipts.mutationId, event.mutationId),
          ),
        );
      return "skipped";
    }

    if (operation !== "delete" && !isSoftDeletePayload(event.payload ?? {})) {
      const revive = await revivePeerTargetRow(
        workspaceId,
        entity,
        event.entityId,
        eventUpdatedAt,
        tx,
      );
      if (revive === "deleted_later_here") {
        await tx
          .update(mutationReceipts)
          .set({
            result: {
              accepted: true,
              skipped: "deleted_later_here",
              source: "peer_sync_event",
              peer_cursor: event.cursor,
              event_updated_at: eventUpdatedAt.toISOString(),
            },
          })
          .where(
            and(
              eq(mutationReceipts.workspaceId, workspaceId),
              eq(mutationReceipts.mutationId, event.mutationId),
            ),
          );
        return "skipped";
      }
    }

    const applied = await applySyncChange(workspaceId, change, tx, {
      peerReplay: { updatedAt: eventUpdatedAt },
    });

    // Belt-and-suspenders for writers that still stamp now (e.g. tasks).
    // Preserve the event time on soft-deleted rows too. An email snapshot can
    // resolve to an existing thread by inbox/thread key.
    if (operation !== "delete" || (applied !== null && applied !== undefined)) {
      let stampedId = event.entityId;
      if (
        entity === "email_thread" &&
        applied !== null &&
        typeof applied === "object" &&
        "id" in applied &&
        typeof applied.id === "string"
      ) {
        stampedId = applied.id;
      }
      await stampPeerEntityUpdatedAt(
        workspaceId,
        entity,
        stampedId,
        eventUpdatedAt,
        tx,
      );
    }

    await tx
      .update(mutationReceipts)
      .set({
        result: {
          accepted: true,
          source: "peer_sync_event",
          peer_cursor: event.cursor,
          event_updated_at: eventUpdatedAt.toISOString(),
        },
      })
      .where(
        and(
          eq(mutationReceipts.workspaceId, workspaceId),
          eq(mutationReceipts.mutationId, event.mutationId),
        ),
      );

    return "applied";
  });
}

export async function pullWorkspaceSyncEvents(
  workspaceId: string,
  deps: { fetchFn?: typeof fetch } = {},
): Promise<{
  applied: number;
  duplicate: number;
  skipped: number;
  peerMissing?: boolean;
  resyncNeeded?: boolean;
  /** Peer tip captured when resync was requested (set pull cursor after reload). */
  peerLastSyncId?: number;
  stuck?: { cursor: number; entity: string; entityId: string; error: string };
}> {
  const fetchFn = deps.fetchFn ?? fetch;
  const config = getCoreReplicationConfig();
  if (!config) {
    return { applied: 0, duplicate: 0, skipped: 0 };
  }

  let after = await getSyncEventPullCursor(workspaceId);
  let applied = 0;
  let duplicate = 0;
  let skipped = 0;
  let sawEventsThisTick = false;

  for (;;) {
    const url = new URL(
      `${config.peerUrl}/internal/core-replication/sync-events`,
    );
    url.searchParams.set("workspace_id", workspaceId);
    url.searchParams.set("after", String(after));
    url.searchParams.set("limit", String(PAGE_SIZE));

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

    let payload: SyncEventsFeedResponse;
    try {
      const response = await fetchFn(url, {
        method: "GET",
        headers: replicationHeaders(config.secret),
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.text();
        // Peer not yet deployed with this route — skip ordered pull; table LWW continues.
        if (response.status === 404) {
          return { applied: 0, duplicate: 0, skipped: 0, peerMissing: true };
        }
        throw new Error(
          `pull sync-events failed (${response.status}): ${body}`,
        );
      }
      payload = (await response.json()) as SyncEventsFeedResponse;
    } finally {
      clearTimeout(timeout);
    }

    if (payload.resync_needed) {
      clearEmptyBehindTicks(workspaceId);
      appendOpsLog(
        "error",
        "core sync-events pull resync_needed",
        `workspace=${workspaceId} after=${after} — peer log has a gap; starting full resync`,
      );
      return {
        applied,
        duplicate,
        skipped,
        resyncNeeded: true,
        peerLastSyncId: payload.last_sync_id,
      };
    }

    if (syncEventPullCursorAheadOfPeer(after, payload.last_sync_id)) {
      // Never silently look "caught up": our cursor is beyond the peer's log
      // tip, so no future peer event would ever be returned. Full resync
      // (snapshot reload + cursor to captured tip) is the only safe heal.
      clearEmptyBehindTicks(workspaceId);
      appendOpsLog(
        "error",
        "core sync-events pull cursor ahead of peer",
        `workspace=${workspaceId} after=${after} peer_last_sync_id=${payload.last_sync_id} — peer log regressed; starting full resync`,
      );
      return {
        applied,
        duplicate,
        skipped,
        resyncNeeded: true,
        peerLastSyncId: payload.last_sync_id,
      };
    }

    const eventsReturned = payload.events?.length ?? 0;
    const lag = classifySyncEventPullLag({
      after,
      peerLastSyncId: payload.last_sync_id,
      eventsReturned,
    });
    if (lag === "stalled_behind") {
      // Count consecutive *ticks* with an empty feed while behind — not every
      // page of a multi-page catch-up (a large backlog that returns events is fine).
      if (noteEmptyBehindTick(workspaceId)) {
        appendOpsLog(
          "error",
          "core sync-events pull cursor behind peer",
          `workspace=${workspaceId} after=${after} peer_last_sync_id=${payload.last_sync_id} — feed empty for ${SYNC_EVENT_STALLED_BEHIND_TICKS} ticks; starting full resync`,
        );
        return {
          applied,
          duplicate,
          skipped,
          resyncNeeded: true,
          peerLastSyncId: payload.last_sync_id,
        };
      }
      appendOpsLog(
        "warn",
        "core sync-events pull empty while behind",
        `workspace=${workspaceId} after=${after} peer_last_sync_id=${payload.last_sync_id} — waiting for consecutive empty ticks before resync`,
      );
      break;
    }

    if (!eventsReturned) {
      if (!sawEventsThisTick) {
        // Caught up (tip ≤ after) with an empty feed.
        clearEmptyBehindTicks(workspaceId);
      }
      break;
    }

    sawEventsThisTick = true;
    clearEmptyBehindTicks(workspaceId);

    for (const raw of payload.events) {
      const event: SyncEventRow = {
        cursor: raw.cursor,
        mutationId: raw.mutation_id,
        deviceId: raw.device_id,
        entity: raw.entity,
        entityId: raw.entity_id,
        operation: raw.operation,
        payload: raw.payload ?? {},
        createdAt: new Date(raw.created_at),
      };
      let result: "applied" | "duplicate" | "skipped";
      try {
        result = await applyPeerSyncEvent(workspaceId, event);
      } catch (error) {
        // OS-49: do not advance past a failed event — leave it visible and retry.
        const message = error instanceof Error ? error.message : String(error);
        appendOpsLog(
          "error",
          "core sync-events pull stuck",
          `workspace=${workspaceId} cursor=${event.cursor} ${event.operation} ${event.entity}/${event.entityId}: ${message}`,
        );
        return {
          applied,
          duplicate,
          skipped,
          stuck: {
            cursor: event.cursor,
            entity: event.entity,
            entityId: event.entityId,
            error: message,
          },
        };
      }
      if (result === "applied") {
        applied += 1;
        // Open desktop shells subscribe on local — rebroadcast before PowerSync.
        const { publishWorkspaceUpdatedFromSyncEvent } = await import(
          "./sync-event-live-publish.js"
        );
        publishWorkspaceUpdatedFromSyncEvent(workspaceId, event);
      } else if (result === "duplicate") duplicate += 1;
      else skipped += 1;
      if (result === "skipped" && !parseSyncEntity(event.entity)) {
        // Unknown entity (peer newer than this build): the cursor still moves
        // so one new entity type cannot wedge the feed; table LWW carries the
        // row. Make the skip visible instead of silent.
        appendOpsLog(
          "warn",
          "core sync-events pull skipped unknown entity",
          `workspace=${workspaceId} cursor=${event.cursor} ${event.entity}/${event.entityId} (table LWW will carry it)`,
        );
      }
      after = Math.max(after, event.cursor);
      await setSyncEventPullCursor(workspaceId, after);
    }

    if (!payload.has_more) {
      break;
    }
  }

  return { applied, duplicate, skipped };
}

/**
 * Replica (local-core) pulls ordered sync_events from the peer leader clock.
 * Cloud does not pull this feed — one leader, no second peer LWW authority.
 */
export async function pullPeerSyncEvents(
  hooks: PullPeerSyncEventsHooks = {},
): Promise<void> {
  const config = getCoreReplicationConfig();
  if (!config || config.role !== "local") {
    return;
  }

  if (!isSyncEventPullEnabled()) {
    appendOpsLog(
      "info",
      "core sync-events pull skipped",
      "CORE_REPLICATION_SYNC_EVENTS_PULL=0 (emergency off-switch; table LWW continues)",
    );
    return;
  }

  const getPending = hooks.getPendingUnpushedState ?? getPendingUnpushedState;
  const pullWorkspace =
    hooks.pullWorkspaceSyncEvents ?? pullWorkspaceSyncEvents;
  const { beginSyncEventResync } = await import("./sync-event-resync.js");
  const startResync = hooks.beginSyncEventResync ?? beginSyncEventResync;

  let pending: PendingUnpushedState;
  try {
    pending = await getPending();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Fail closed: do not pull or advance cursors when pending-state inspect fails.
    if (!loggedPendingInspectFail) {
      loggedPendingInspectFail = true;
      appendOpsLog(
        "warn",
        "core sync-events pending-state inspect failed",
        `${message}; pull skipped this tick`,
      );
    }
    return;
  }
  loggedPendingInspectFail = false;
  syncPendingAckWithState(pending);
  if (shouldPauseSyncEventPull(pending, getPendingSyncEventPullAck())) {
    if (!loggedPendingPullPause) {
      loggedPendingPullPause = true;
      appendOpsLog(
        "warn",
        "core sync-events pull paused",
        `pending unpushed local state (${formatPendingUnpushedSummary(pending)}); waiting for desktop confirm`,
      );
    }
    return;
  }
  loggedPendingPullPause = false;

  const workspaceIds = replicationWorkspaceIds();
  if (workspaceIds.length === 0) {
    if (!loggedNoWorkspaceIds) {
      loggedNoWorkspaceIds = true;
      appendOpsLog(
        "warn",
        "core sync-events pull skipped",
        "CORE_REPLICATION_WORKSPACE_IDS is empty — ordered pull has no workspace to follow (table LWW continues)",
      );
    }
    return;
  }
  loggedNoWorkspaceIds = false;

  for (const workspaceId of workspaceIds) {
    const result = await pullWorkspace(workspaceId);
    if (result.peerMissing) {
      appendOpsLog(
        "info",
        `core sync-events pull ${workspaceId}`,
        "peer feed not deployed yet (404); table LWW continues",
      );
      continue;
    }
    if (result.stuck) {
      appendOpsLog(
        "error",
        `core sync-events pull ${workspaceId} stuck`,
        `cursor=${result.stuck.cursor} ${result.stuck.entity}/${result.stuck.entityId}: ${result.stuck.error} (cursor not advanced; will retry)`,
      );
      continue;
    }
    if (result.resyncNeeded) {
      // Snapshot reload (pull cursors only) + ordered cursor to captured tip.
      void startResync(workspaceId, {
        peerLastSyncId: result.peerLastSyncId,
      });
      continue;
    }
    if (result.applied + result.duplicate + result.skipped > 0) {
      appendOpsLog(
        "info",
        `core sync-events pull ${workspaceId}`,
        `${result.applied} applied, ${result.duplicate} duplicate, ${result.skipped} skipped`,
      );
    }
  }
}
