import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";

import { db, sqlClient } from "../../db/index.js";
import { replicationReconcileMismatches } from "../../db/schema.js";
import { appendOpsLog } from "../../lib/ops-log-buffer.js";
import { getCoreReplicationConfig } from "./config.js";
import type { ReplicatedTable } from "./constants.js";
import { tableExists, toIso } from "./cursors.js";
import { listActiveReplicatedTables, sanitizeOutboundRow } from "./fetch.js";
import { isReplicationReconcileEnabled } from "./reconcile-gate.js";
import {
  getTableSpec,
  rowIdFromPk,
  type KnownTable,
  type TableSpec,
} from "./tables.js";
import type {
  ReplicationApplyRequest,
  ReplicationApplyResponse,
  ReplicationChange,
  ReplicationRow,
  TableFingerprint,
} from "./types.js";
import { applyRemoteChanges } from "./apply.js";
import {
  filterDeletedStubsForReconcile,
  loadLocalCandidateRows,
  syncEntityForTable,
  type ReconcileCandidateRow,
} from "./reconcile-delete-guard.js";
import {
  MAX_DRIFT_REPAIR_PER_TABLE,
  buildRowDigest,
  digestExtraColumnsFor,
  fingerprintLine,
  planReconcile,
  type RowDigestEntry,
  digestIsContentOnly,
} from "./reconcile-digest.js";

export { isReplicationReconcileEnabled } from "./reconcile-gate.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const RECONCILE_INTERVAL_MS = 60 * 60 * 1000;

let lastReconcileAt = 0;

function replicationHeaders(secret: string): HeadersInit {
  return {
    Authorization: `Bearer ${secret}`,
    "Content-Type": "application/json",
  };
}

function rowKeyExpr(spec: TableSpec): string {
  if (spec.pk.length === 1) {
    return `"${spec.pk[0]}"::text`;
  }
  return `(${spec.pk.map((col) => `coalesce("${col}"::text, '')`).join(" || '|' || ")})`;
}

/**
 * Ordered per-row digests (key, updated_at + content extras). Order is the DB
 * `ORDER BY 1` on the key so both cores hash rows identically.
 */
export async function listReplicationRowDigests(
  table: KnownTable,
): Promise<RowDigestEntry[] | null> {
  const spec = getTableSpec(table);
  if (!spec || !(await tableExists(spec.name))) {
    return null;
  }
  const keyExpr = rowKeyExpr(spec);
  const updatedCol = spec.updatedAtColumn;
  const extraCols = digestExtraColumnsFor(spec.name);
  const extraSelect = extraCols
    .map((col, index) => `, "${col}"::text AS extra_${index}`)
    .join("");
  const rows = (await sqlClient.unsafe(
    `
      SELECT
        ${keyExpr} AS row_key,
        "${updatedCol}" AS updated_at${extraSelect}
      FROM "${spec.name}"
      ORDER BY 1
    `,
  )) as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    key: String(row.row_key),
    digest: buildRowDigest(
      toIso(row.updated_at as Date | string),
      extraCols.map((_, index) => {
        const value = row[`extra_${index}`];
        return value == null ? null : String(value);
      }),
      { contentOnly: digestIsContentOnly(spec.name) },
    ),
  }));
}

export async function computeTableFingerprint(
  table: KnownTable,
): Promise<TableFingerprint | null> {
  const spec = getTableSpec(table);
  const entries = await listReplicationRowDigests(table);
  if (!spec || !entries) {
    return null;
  }

  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(fingerprintLine(entry));
  }
  return {
    table: spec.name,
    count: entries.length,
    fingerprint: hash.digest("hex"),
  };
}

export async function listReplicationRowKeys(
  table: KnownTable,
): Promise<string[]> {
  const spec = getTableSpec(table);
  if (!spec || !(await tableExists(spec.name))) {
    return [];
  }
  const keyExpr = rowKeyExpr(spec);
  const rows = (await sqlClient.unsafe(
    `SELECT ${keyExpr} AS row_key FROM "${spec.name}" ORDER BY 1`,
  )) as Array<{ row_key: string }>;
  return rows.map((row) => row.row_key);
}

export async function fetchLocalRowsByKeys(
  table: KnownTable,
  keys: string[],
): Promise<ReplicationChange[]> {
  const spec = getTableSpec(table);
  if (!spec || keys.length === 0 || !(await tableExists(spec.name))) {
    return [];
  }
  const keyExpr = rowKeyExpr(spec);
  const placeholders = keys.map((_, i) => `$${i + 1}`).join(", ");
  const rows = (await sqlClient.unsafe(
    `SELECT row_to_json(t) AS row FROM (
       SELECT * FROM "${spec.name}" WHERE ${keyExpr} IN (${placeholders})
     ) t`,
    keys as never[],
  )) as Array<{ row: ReplicationRow }>;
  // Same outbound sanitising as the cursor feed (no webhook secrets, no
  // machine-local paths, no bunq_* credentials).
  return rows.map((entry) => ({
    table: spec.name,
    row: sanitizeOutboundRow(spec.name, entry.row),
  }));
}

export type ReconcileMismatchSummary = {
  tableName: string;
  localCount: number;
  peerCount: number;
  missingLocally: number;
  missingOnPeer: number;
  checkedAt: string;
};

export async function listReplicationReconcileMismatches(): Promise<
  ReconcileMismatchSummary[]
> {
  const rows = await db.select().from(replicationReconcileMismatches);
  return rows.map((row) => ({
    tableName: row.tableName,
    localCount: row.localCount,
    peerCount: row.peerCount,
    missingLocally: row.missingLocally,
    missingOnPeer: row.missingOnPeer,
    checkedAt: row.checkedAt.toISOString(),
  }));
}

async function fetchPeerFingerprint(
  peerUrl: string,
  secret: string,
  table: string,
): Promise<TableFingerprint> {
  const url = new URL(`${peerUrl}/internal/core-replication/table-fingerprint`);
  url.searchParams.set("table", table);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: replicationHeaders(secret),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(
        `peer fingerprint ${table} failed (${response.status}): ${body}`,
      );
    }
    return (await response.json()) as TableFingerprint;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchPeerRowKeys(
  peerUrl: string,
  secret: string,
  table: string,
): Promise<{ keys: string[]; digests: Record<string, string> | null }> {
  const url = new URL(`${peerUrl}/internal/core-replication/table-keys`);
  url.searchParams.set("table", table);
  // Older peers ignore this and return keys only (drift then stays unknown).
  url.searchParams.set("digests", "1");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: replicationHeaders(secret),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(
        `peer table-keys ${table} failed (${response.status}): ${body}`,
      );
    }
    const payload = (await response.json()) as {
      keys: string[];
      digests?: Record<string, string>;
    };
    return {
      keys: payload.keys ?? [],
      digests: payload.digests ?? null,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchPeerRowsByKeys(
  peerUrl: string,
  secret: string,
  table: string,
  keys: string[],
): Promise<ReplicationChange[]> {
  if (keys.length === 0) return [];
  const url = new URL(`${peerUrl}/internal/core-replication/rows`);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: replicationHeaders(secret),
      body: JSON.stringify({ table, keys }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(
        `peer rows ${table} failed (${response.status}): ${body}`,
      );
    }
    const payload = (await response.json()) as { changes: ReplicationChange[] };
    return payload.changes ?? [];
  } finally {
    clearTimeout(timeout);
  }
}

async function pushChangesToPeer(
  peerUrl: string,
  secret: string,
  table: string,
  changes: ReplicationChange[],
): Promise<void> {
  if (changes.length === 0) return;
  const body: ReplicationApplyRequest = { table, changes };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(`${peerUrl}/internal/core-replication/apply`, {
      method: "POST",
      headers: replicationHeaders(secret),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`reconcile push ${table} failed (${response.status}): ${text}`);
    }
    const result = (await response.json()) as ReplicationApplyResponse;
    if (result.failed?.length) {
      appendOpsLog(
        "warn",
        `core replication reconcile push had failures ${table}`,
        `${result.failed.length} failed`,
      );
    }
  } finally {
    clearTimeout(timeout);
  }
}

export async function reconcileTable(
  table: ReplicatedTable,
  peerUrl: string,
  secret: string,
): Promise<void> {
  const local = await computeTableFingerprint(table);
  if (!local) return;
  const peer = await fetchPeerFingerprint(peerUrl, secret, table);
  if (
    local.count === peer.count &&
    local.fingerprint === peer.fingerprint
  ) {
    await db
      .delete(replicationReconcileMismatches)
      .where(eq(replicationReconcileMismatches.tableName, table));
    return;
  }

  const localEntries = (await listReplicationRowDigests(table)) ?? [];
  const localDigests = new Map(
    localEntries.map((entry) => [entry.key, entry.digest] as const),
  );
  const peerRows = await fetchPeerRowKeys(peerUrl, secret, table);
  const peerKeys = new Set(peerRows.keys);
  const peerDigests = peerRows.digests
    ? new Map(Object.entries(peerRows.digests))
    : null;
  const plan = planReconcile(localDigests, peerKeys, peerDigests);
  const { missingLocally, missingOnPeer } = plan;
  // Same ids, different content/updated_at: re-send both ways; apply-side LWW
  // (and entity_counters max-merge) decides the winner.
  const drifted = plan.drifted.slice(0, MAX_DRIFT_REPAIR_PER_TABLE);

  await db
    .insert(replicationReconcileMismatches)
    .values({
      tableName: table,
      localCount: local.count,
      peerCount: peer.count,
      localFingerprint: local.fingerprint,
      peerFingerprint: peer.fingerprint,
      missingLocally: missingLocally.length,
      missingOnPeer: missingOnPeer.length,
      checkedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: replicationReconcileMismatches.tableName,
      set: {
        localCount: local.count,
        peerCount: peer.count,
        localFingerprint: local.fingerprint,
        peerFingerprint: peer.fingerprint,
        missingLocally: missingLocally.length,
        missingOnPeer: missingOnPeer.length,
        checkedAt: new Date(),
      },
    });

  appendOpsLog(
    "warn",
    `core replication reconcile mismatch ${table}`,
    `local=${local.count} peer=${peer.count} missingLocally=${missingLocally.length} missingOnPeer=${missingOnPeer.length} drifted=${plan.drifted.length}${
      peerDigests ? "" : " (peer has no digests)"
    }`,
  );

  // Enqueue: pull missing/drifted local rows from peer, push missing/drifted peer rows.
  const BATCH = 50;
  // SC-142: rows missing on one side are only copied when the leader's ordered
  // log does not show them as deleted. Drifted rows exist on both sides and
  // are repaired as before.
  const guarded = syncEntityForTable(table) !== null;
  let pullMissing = missingLocally;
  let pushMissing = missingOnPeer;
  if (guarded && missingLocally.length > 0) {
    // Missing locally: this core is the side where the row is missing; the
    // surviving copy is on the peer.
    const peerRows = new Map<string, ReconcileCandidateRow>();
    for (let i = 0; i < missingLocally.length; i += BATCH) {
      const changes = await fetchPeerRowsByKeys(
        peerUrl,
        secret,
        table,
        missingLocally.slice(i, i + BATCH),
      );
      for (const change of changes) {
        peerRows.set(rowKeyFromRow(table, change.row), candidateFromRow(table, change.row));
      }
    }
    const guard = await filterDeletedStubsForReconcile(
      table,
      missingLocally,
      async (keys) =>
        keys.flatMap((key) => {
          const row = peerRows.get(key);
          return row ? [row] : [];
        }),
    );
    pullMissing = guard.allowed;
    logDeleteGuard(table, "pull", guard.blocked, guard.unavailable);
  }
  if (guarded && missingOnPeer.length > 0) {
    // Missing on the peer: the peer is the side where the row is missing; the
    // surviving copy is local.
    const guard = await filterDeletedStubsForReconcile(
      table,
      missingOnPeer,
      (keys) => loadLocalCandidateRows(table, keys),
    );
    pushMissing = guard.allowed;
    logDeleteGuard(table, "push", guard.blocked, guard.unavailable);
  }
  const pullKeys = [...pullMissing, ...drifted];
  const pushKeys = [...pushMissing, ...drifted];
  for (let i = 0; i < pullKeys.length; i += BATCH) {
    const batch = pullKeys.slice(i, i + BATCH);
    const changes = await fetchPeerRowsByKeys(peerUrl, secret, table, batch);
    if (changes.length > 0) {
      await applyRemoteChanges(table, changes, { direction: "pull" });
    }
  }
  for (let i = 0; i < pushKeys.length; i += BATCH) {
    const batch = pushKeys.slice(i, i + BATCH);
    const changes = await fetchLocalRowsByKeys(table, batch);
    await pushChangesToPeer(peerUrl, secret, table, changes);
  }
}

/**
 * Cheap hourly reconcile: fingerprint + id-set diff, enqueue missing rows.
 * No-op when disabled (tests / CORE_REPLICATION_RECONCILE=0) or when due
 * interval has not elapsed unless `force` is set.
 */
export async function runReplicationReconcile(options?: {
  force?: boolean;
}): Promise<void> {
  if (!isReplicationReconcileEnabled()) return;
  const config = getCoreReplicationConfig();
  if (!config) return;

  const now = Date.now();
  if (!options?.force && now - lastReconcileAt < RECONCILE_INTERVAL_MS) {
    return;
  }
  lastReconcileAt = now;

  const tables = await listActiveReplicatedTables();
  for (const table of tables) {
    try {
      await reconcileTable(table, config.peerUrl, config.secret);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendOpsLog(
        "error",
        `core replication reconcile failed ${table}`,
        message,
      );
      console.error(`core replication reconcile failed ${table}`, error);
    }
  }
}

function candidateFromRow(
  table: KnownTable,
  row: ReplicationRow,
): ReconcileCandidateRow {
  const spec = getTableSpec(table);
  const raw = spec ? row[spec.updatedAtColumn] : null;
  let rowTime: string | null = null;
  if (raw != null) {
    const date = new Date(raw as string);
    rowTime = Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return {
    key: rowKeyFromRow(table, row),
    rowTime,
    softDeleted: row.deleted_at != null && row.deleted_at !== "",
  };
}

function logDeleteGuard(
  table: string,
  direction: "pull" | "push",
  blocked: string[],
  unavailable: boolean,
): void {
  if (unavailable) {
    appendOpsLog(
      "warn",
      "core replication reconcile held back missing-row copies " + table,
      direction + ": delete history unavailable",
    );
  }
  if (blocked.length > 0) {
    appendOpsLog(
      "info",
      "core replication reconcile skipped deleted rows " + table,
      direction + ": " + blocked.length + " deleted on the side where missing (" + blocked.slice(0, 20).join(",") + ")",
    );
  }
}

/** Test helper — reset the hourly gate. */
export function resetReconcileScheduleForTests(): void {
  lastReconcileAt = 0;
}

export function rowKeyFromRow(table: KnownTable, row: ReplicationRow): string {
  const spec = getTableSpec(table);
  if (!spec) return String(row.id ?? "");
  return rowIdFromPk(row, spec.pk);
}
