/**
 * Read-only dry-run analyzer for the ordered peer sync_events catch-up pull.
 *
 * Walks all queued peer sync_events after the local pull cursor without
 * writing to Postgres, advancing cursors, or claiming mutation_receipts.
 *
 * Usage (from core/server):
 *   pnpm exec tsx --env-file=~/.config/backsteros/local-core.env src/scripts/dry-run-sync-event-pull.ts
 */
import { sql } from "drizzle-orm";
import { updateEmailThreadMetadataSchema } from "@backsteros/contracts";
import { db } from "../db/index.js";
import {
  resolvePeerEventUpdatedAt,
  shouldSkipPeerEventAsStale,
} from "../services/core-replication/peer-sync-event-apply.js";
import {
  peerTimestampTarget,
  readLocalEntityUpdatedAt,
} from "../services/core-replication/sync-event-replication.js";
import { SYNC_ENTITIES } from "../lib/sync-constants.js";

type FeedEvent = {
  cursor: number;
  mutation_id: string;
  device_id: string | null;
  entity: string;
  entity_id: string;
  operation: string;
  payload: Record<string, unknown> | null;
  created_at: string;
};

type FeedResponse = {
  workspace_id: string;
  after: number;
  last_sync_id: number;
  events: FeedEvent[];
  has_more?: boolean;
  resync_needed?: boolean;
};

type RowState = {
  status: "missing" | "present_active" | "present_deleted";
  updatedAt: Date | null;
  deletedAt: Date | null;
};

type EntityStats = {
  total: number;
  duplicate: number;
  insert: number;
  update: number;
  delete: number;
  skippedStale: number;
  keptDeleted: number;
  revivedEvents: number;
  noopPatchMissing: number;
  wouldOverwriteNewerLocal: number;
  validationErrors: number;
};

const ENTITY_TABLE: Record<
  string,
  { table: string; hasId: boolean; hasDeletedAt: boolean; hasUpdatedAt: boolean }
> = {
  financial_transaction: {
    table: "financial_transactions",
    hasId: true,
    hasDeletedAt: false,
    hasUpdatedAt: true,
  },
  document: {
    table: "documents",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  letter: {
    table: "letters",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  task: {
    table: "tasks",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  workspace_setting: {
    table: "workspace_settings",
    hasId: false,
    hasDeletedAt: false,
    hasUpdatedAt: true,
  },
  email_thread: {
    table: "email_threads",
    hasId: true,
    hasDeletedAt: false,
    hasUpdatedAt: true,
  },
  crm_group: {
    table: "crm_groups",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  project: {
    table: "projects",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  task_comment: {
    table: "task_comments",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  crm_activity: {
    table: "crm_activities",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  task_label: {
    table: "task_labels",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  contact: {
    table: "contacts",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  meeting: {
    table: "meetings",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  crm_group_member: {
    table: "crm_group_members",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  task_activity: {
    table: "task_activities",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
  organization: {
    table: "organizations",
    hasId: true,
    hasDeletedAt: true,
    hasUpdatedAt: true,
  },
};

function isSoftDeletePayload(payload: Record<string, unknown>): boolean {
  const raw = payload.deleted_at ?? payload.deletedAt;
  return raw !== undefined && raw !== null && raw !== "";
}

function snakeToCamel(key: string): string {
  return key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

function camelKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[snakeToCamel(k)] = v;
  }
  return out;
}

function labelFromPayload(entity: string, payload: Record<string, unknown>): string {
  const p = camelKeys(payload);
  const candidates = [
    p.title,
    p.name,
    p.subject,
    p.key,
    p.payee,
    p.memo,
    p.displayName,
    p.threadKey,
    p.body,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      return c.trim().slice(0, 72).replace(/\s+/g, " ");
    }
  }
  if (entity === "financial_transaction" && p.amountCents != null) {
    return `amount_cents=${String(p.amountCents)} booked_on=${String(p.bookedOn ?? "")}`;
  }
  return "(no label in payload)";
}

async function main() {
  const workspaceId =
    process.env.DRY_RUN_WORKSPACE_ID ?? "ws_legacy_default";
  const peerUrl = process.env.CORE_REPLICATION_PEER_URL;
  const secret = process.env.CORE_REPLICATION_SECRET;
  if (!peerUrl || !secret) {
    throw new Error("CORE_REPLICATION_PEER_URL and CORE_REPLICATION_SECRET required");
  }

  // 1. Read local pull cursor (read-only)
  const stateRows = (await db.execute(
    sql`SELECT after_cursor, updated_at FROM core_sync_event_replication_state WHERE workspace_id = ${workspaceId} LIMIT 1`,
  )) as unknown as { after_cursor: number | string; updated_at: Date | string }[];
  const startCursor = Number(stateRows[0]?.after_cursor ?? 0);
  console.log(`Workspace: ${workspaceId}`);
  console.log(`Local pull cursor: ${startCursor} (stuck since ${String(stateRows[0]?.updated_at ?? "unknown")})`);

  // 2. Fetch all queued events from cloud peer (read-only GET)
  const events: FeedEvent[] = [];
  let after = startCursor;
  let lastSyncId = 0;
  let resyncNeeded = false;
  for (;;) {
    const url = new URL(`${peerUrl}/internal/core-replication/sync-events`);
    url.searchParams.set("workspace_id", workspaceId);
    url.searchParams.set("after", String(after));
    url.searchParams.set("limit", "500");
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
    });
    if (!resp.ok) {
      throw new Error(`Peer fetch failed (${resp.status}): ${await resp.text()}`);
    }
    const page = (await resp.json()) as FeedResponse;
    lastSyncId = page.last_sync_id;
    if (page.resync_needed) {
      resyncNeeded = true;
      break;
    }
    if (!page.events.length) break;
    const until = process.env.DRY_RUN_UNTIL
      ? Number(process.env.DRY_RUN_UNTIL)
      : Number.POSITIVE_INFINITY;
    for (const ev of page.events) {
      events.push(ev);
      after = ev.cursor;
    }
    if (after >= until) {
      events.splice(0, events.length, ...events.filter((ev) => ev.cursor <= until));
      break;
    }
    if (!page.has_more) break;
  }

  console.log(`Fetched ${events.length} queued events (cursor ${events[0]?.cursor ?? "-"}..${events[events.length - 1]?.cursor ?? "-"}, peer last_sync_id=${lastSyncId}, resync_needed=${resyncNeeded})`);

  // 3. Load existing local mutation_receipts for the mutation_ids in this feed
  const receiptRows = (await db.execute(
    sql`SELECT mutation_id FROM mutation_receipts WHERE workspace_id = ${workspaceId}`,
  )) as unknown as { mutation_id: string }[];
  const knownReceipts = new Set<string>(receiptRows.map((r) => r.mutation_id));

  // 4. Load local financial_transaction_tombstones (for hard-delete check)
  const tombstoneRows = (await db.execute(
    sql`SELECT id FROM financial_transaction_tombstones WHERE workspace_id = ${workspaceId}`,
  )) as unknown as { id: string }[];
  const ftTombstones = new Set<string>(tombstoneRows.map((r) => r.id));

  // 5. Load initial local row states for every entity table seen in the feed
  const entitiesSeen = [...new Set(events.map((e) => e.entity))];
  const initialStates = new Map<string, RowState>(); // key: `${entity}:${entityId}`

  for (const entity of entitiesSeen) {
    const meta = ENTITY_TABLE[entity];
    if (!meta || !meta.hasId) continue;
    const cols = meta.hasDeletedAt
      ? sql`SELECT id, updated_at, deleted_at FROM ${sql.identifier(meta.table)} WHERE workspace_id = ${workspaceId}`
      : sql`SELECT id, updated_at, NULL::timestamptz AS deleted_at FROM ${sql.identifier(meta.table)} WHERE workspace_id = ${workspaceId}`;
    const rows = (await db.execute(cols)) as unknown as {
      id: string;
      updated_at: Date | string | null;
      deleted_at: Date | string | null;
    }[];
    for (const r of rows) {
      const deletedAt = r.deleted_at ? new Date(r.deleted_at) : null;
      const updatedAt = r.updated_at ? new Date(r.updated_at) : null;
      initialStates.set(`${entity}:${r.id}`, {
        status: deletedAt ? "present_deleted" : "present_active",
        updatedAt,
        deletedAt,
      });
    }
  }

  // workspace_settings has one row per workspace and no id column.
  for (const ev of events) {
    if (ev.entity !== "workspace_setting") continue;
    const key = "workspace_setting:" + ev.entity_id;
    if (initialStates.has(key)) continue;
    const row = await db.execute(
      sql`SELECT updated_at FROM workspace_settings WHERE workspace_id = ${workspaceId} LIMIT 1`,
    ) as unknown as { updated_at: Date | string | null }[];
    if (row[0]) {
      initialStates.set(key, {
        status: "present_active",
        updatedAt: row[0].updated_at ? new Date(row[0].updated_at) : null,
        deletedAt: null,
      });
    }
  }

  // Project types, so the dry run can flag LOCATION_REQUIRES_CODEBASE.
  const projectTypes = new Map<string, string>();
  {
    const rows = (await db.execute(
      sql`SELECT id, type FROM projects WHERE workspace_id = ${workspaceId}`,
    )) as unknown as { id: string; type: string }[];
    for (const row of rows) projectTypes.set(row.id, row.type);
  }
  const legacyLocationEvents: { cursor: number; entityId: string; type: string }[] = [];

  const timestampChecks = new Set<string>();
  for (const entity of entitiesSeen) {
    if (await peerTimestampTarget(entity, db)) timestampChecks.add(entity);
  }

  // Check the actual replay helper against the snapshot before simulating.
  const verifiedEntities = new Set<string>();
  for (const ev of events) {
    if (verifiedEntities.has(ev.entity)) continue;
    if (!(SYNC_ENTITIES as readonly string[]).includes(ev.entity)) continue;
    const initial = initialStates.get(ev.entity + ":" + ev.entity_id);
    if (!initial) continue;
    const actual = await readLocalEntityUpdatedAt(
      workspaceId,
      ev.entity as (typeof SYNC_ENTITIES)[number],
      ev.entity_id,
      db,
    );
    if ((actual?.getTime() ?? null) !== (initial.updatedAt?.getTime() ?? null)) {
      throw new Error("Dry-run timestamp mismatch for " + ev.entity + " " + ev.entity_id);
    }
    verifiedEntities.add(ev.entity);
  }
  console.log("Verified live timestamp reader for: " + [...verifiedEntities].join(", "));

  // Deep copy into simulated states
  const simStates = new Map<string, RowState>();
  for (const [k, v] of initialStates) {
    simStates.set(k, { ...v });
  }

  const statsByEntity = new Map<string, EntityStats>();
  const getStats = (entity: string): EntityStats => {
    let s = statsByEntity.get(entity);
    if (!s) {
      s = {
        total: 0,
        duplicate: 0,
        insert: 0,
        update: 0,
        delete: 0,
        skippedStale: 0,
        keptDeleted: 0,
        revivedEvents: 0,
        noopPatchMissing: 0,
        wouldOverwriteNewerLocal: 0,
        validationErrors: 0,
      };
      statsByEntity.set(entity, s);
    }
    return s;
  };

  // Track per-row history for net effect analysis
  const touchedKeys = new Set<string>();
  const rowMeta = new Map<
    string,
    {
      entity: string;
      entityId: string;
      label: string;
      firstCursor: number;
      lastCursor: number;
      lastEventAt: string;
      wasInsertedOrRevived: boolean;
      wasDeletedLater: boolean;
    }
  >();

  let stuckEventCheck: {
    found: boolean;
    cursor: number;
    entityId: string;
    valid: boolean;
    normalizedDueDate?: string | null;
    error?: string;
  } | null = null;

  const emailValidationFailures: { cursor: number; entityId: string; error: string }[] = [];
  const eventDecisions = new Map<number, string>();
  const staleDeletes = new Map<string, { entity: string; entityId: string; cursor: number }>();

  for (const ev of events) {
    const stats = getStats(ev.entity);
    stats.total++;
    const payload = ev.payload ?? {};
    const eventUpdatedAt = resolvePeerEventUpdatedAt({
      payload,
      createdAt: new Date(ev.created_at),
    });

    // Validate email_thread payloads against updated updateEmailThreadMetadataSchema
    if (ev.entity === "email_thread" && ev.operation !== "delete") {
      const camel = camelKeys(payload);
      const parsed = updateEmailThreadMetadataSchema.safeParse(camel);
      if (ev.cursor === 67046 || ev.entity_id === "033f873be8d4dd6d903c9") {
        stuckEventCheck = {
          found: true,
          cursor: ev.cursor,
          entityId: ev.entity_id,
          valid: parsed.success,
          normalizedDueDate: parsed.success ? (parsed.data.dueDate ?? null) : undefined,
          error: parsed.success ? undefined : JSON.stringify(parsed.error.issues),
        };
      }
      if (!parsed.success) {
        stats.validationErrors++;
        if (emailValidationFailures.length < 10) {
          emailValidationFailures.push({
            cursor: ev.cursor,
            entityId: ev.entity_id,
            error: JSON.stringify(parsed.error.issues),
          });
        }
      }
    }

    // 1. Duplicate receipt check
    if (knownReceipts.has(ev.mutation_id)) {
      stats.duplicate++;
      continue;
    }
    knownReceipts.add(ev.mutation_id);

    const key = `${ev.entity}:${ev.entity_id}`;
    const meta = ENTITY_TABLE[ev.entity];
    const current: RowState = simStates.get(key) ?? {
      status: "missing",
      updatedAt: null,
      deletedAt: null,
    };

    // 2. Stale check, using the same entity mapping as applyPeerSyncEvent.
    eventDecisions.set(ev.cursor, "other");
    const staleCheckedByCode = timestampChecks.has(ev.entity);
    if (
      staleCheckedByCode &&
      shouldSkipPeerEventAsStale(eventUpdatedAt, current.updatedAt)
    ) {
      stats.skippedStale++;
      eventDecisions.set(ev.cursor, "stale");
      if (ev.operation === "delete" || isSoftDeletePayload(payload)) {
        staleDeletes.set(
          key,
          { entity: ev.entity, entityId: ev.entity_id, cursor: ev.cursor },
        );
      }
      continue;
    }
    if (
      !staleCheckedByCode &&
      current.status !== "missing" &&
      shouldSkipPeerEventAsStale(eventUpdatedAt, current.updatedAt)
    ) {
      stats.wouldOverwriteNewerLocal++;
    }

    const softDelete = isSoftDeletePayload(payload);
    const isDeleteOp = ev.operation === "delete" || softDelete;

    // Peer replay allows stored legacy locations (allowStoredCodebaseLocations).
    // Record events that the user-edit rule would have rejected.
    if (ev.entity === "project" && ev.operation !== "delete" && !isSoftDeletePayload(payload)) {
      const rawType = payload.type;
      const nextType =
        typeof rawType === "string" && rawType.trim()
          ? rawType
          : (projectTypes.get(ev.entity_id) ?? "general");
      const locKeys = [
        "development",
        "production",
        "development_path",
        "developmentPath",
        "production_path",
        "productionPath",
        "development_location",
        "developmentLocation",
        "production_location",
        "productionLocation",
      ];
      const hasLocation = locKeys.some((k) => {
        const v = payload[k];
        if (v == null) return false;
        if (typeof v === "string") return v.trim() !== "";
        return true;
      });
      if (hasLocation && nextType !== "codebase") {
        legacyLocationEvents.push({
          cursor: ev.cursor,
          entityId: ev.entity_id,
          type: nextType,
        });
      }
      if (typeof rawType === "string" && rawType.trim()) {
        projectTypes.set(ev.entity_id, rawType);
      }
    }

    // 3. revivePeerTargetRow check (only for tables with deleted_at)
    let revivedThisEvent = false;
    if (!isDeleteOp && meta?.hasDeletedAt && current.status === "present_deleted") {
      if (
        current.deletedAt &&
        current.deletedAt.getTime() > eventUpdatedAt.getTime()
      ) {
        stats.keptDeleted++;
        eventDecisions.set(ev.cursor, "keptDeleted");
        continue;
      }
      revivedThisEvent = true;
      stats.revivedEvents++;
    }

    touchedKeys.add(key);
    const existingInfo = rowMeta.get(key);
    const label = labelFromPayload(ev.entity, payload);
    const info = existingInfo ?? {
      entity: ev.entity,
      entityId: ev.entity_id,
      label,
      firstCursor: ev.cursor,
      lastCursor: ev.cursor,
      lastEventAt: eventUpdatedAt.toISOString(),
      wasInsertedOrRevived: false,
      wasDeletedLater: false,
    };
    if (info.label === "(no label in payload)" && label !== "(no label in payload)") {
      info.label = label;
    }
    info.lastCursor = ev.cursor;
    info.lastEventAt = eventUpdatedAt.toISOString();
    rowMeta.set(key, info);

    // 4. Classify apply
    if (isDeleteOp) {
      stats.delete++;
      if (info.wasInsertedOrRevived) {
        info.wasDeletedLater = true;
      }
      if (meta?.hasDeletedAt) {
        simStates.set(key, {
          status: "present_deleted",
          updatedAt: eventUpdatedAt,
          deletedAt: eventUpdatedAt,
        });
      } else {
        simStates.set(key, {
          status: "missing",
          updatedAt: null,
          deletedAt: null,
        });
      }
    } else if (current.status === "missing") {
      if (ev.operation === "patch") {
        stats.noopPatchMissing++;
      } else {
        stats.insert++;
        info.wasInsertedOrRevived = true;
        simStates.set(key, {
          status: "present_active",
          updatedAt: eventUpdatedAt,
          deletedAt: null,
        });
      }
    } else {
      stats.update++;
      if (revivedThisEvent) {
        info.wasInsertedOrRevived = true;
      }
      simStates.set(key, {
        status: "present_active",
        updatedAt: eventUpdatedAt,
        deletedAt: null,
      });
    }
  }

  // 6. Compute NET recreated / revived rows per entity
  type NetRow = {
    entity: string;
    entityId: string;
    initial: RowState["status"];
    final: RowState["status"];
    label: string;
    firstCursor: number;
    lastCursor: number;
    lastEventAt: string;
    inFtTombstones?: boolean;
  };
  const netRecreatedByEntity = new Map<string, NetRow[]>();
  const transientByEntity = new Map<string, number>();

  for (const key of touchedKeys) {
    const info = rowMeta.get(key)!;
    const init = initialStates.get(key)?.status ?? "missing";
    const fin = simStates.get(key)?.status ?? "missing";
    if ((init === "missing" || init === "present_deleted") && fin === "present_active") {
      const list = netRecreatedByEntity.get(info.entity) ?? [];
      list.push({
        entity: info.entity,
        entityId: info.entityId,
        initial: init,
        final: fin,
        label: info.label,
        firstCursor: info.firstCursor,
        lastCursor: info.lastCursor,
        lastEventAt: info.lastEventAt,
        inFtTombstones:
          info.entity === "financial_transaction"
            ? ftTombstones.has(info.entityId)
            : undefined,
      });
      netRecreatedByEntity.set(info.entity, list);
    } else if (
      (init === "missing" || init === "present_deleted") &&
      info.wasInsertedOrRevived &&
      fin !== "present_active"
    ) {
      transientByEntity.set(
        info.entity,
        (transientByEntity.get(info.entity) ?? 0) + 1,
      );
    }
  }

  console.log("\n=== STUCK EVENT VALIDATION ===");
  console.log(JSON.stringify(stuckEventCheck, null, 2));
  if (emailValidationFailures.length) {
    console.log("Email validation failures:", JSON.stringify(emailValidationFailures, null, 2));
  } else {
    console.log("All queued email_thread upsert events pass updateEmailThreadMetadataSchema!");
  }

  console.log("\n=== PER-ENTITY EVENT COUNTS ===");
  const header = [
    "entity".padEnd(22),
    "total".padStart(6),
    "dup".padStart(5),
    "ins".padStart(6),
    "upd".padStart(6),
    "del".padStart(6),
    "stale".padStart(6),
    "keptDel".padStart(7),
    "revive".padStart(6),
    "ovrNewer".padStart(8),
  ].join(" ");
  console.log(header);
  console.log("-".repeat(header.length));

  const sortedEntities = [...statsByEntity.entries()].sort(
    (a, b) => b[1].total - a[1].total,
  );
  for (const [ent, s] of sortedEntities) {
    console.log(
      [
        ent.padEnd(22),
        String(s.total).padStart(6),
        String(s.duplicate).padStart(5),
        String(s.insert).padStart(6),
        String(s.update).padStart(6),
        String(s.delete).padStart(6),
        String(s.skippedStale).padStart(6),
        String(s.keptDeleted).padStart(7),
        String(s.revivedEvents).padStart(6),
        String(s.wouldOverwriteNewerLocal).padStart(8),
      ].join(" "),
    );
  }

  console.log("\n=== NET RECREATED / REVIVED ROWS (initial missing or deleted -> final active) ===");
  for (const [ent] of sortedEntities) {
    const list = netRecreatedByEntity.get(ent) ?? [];
    const fromMissing = list.filter((r) => r.initial === "missing").length;
    const fromDeleted = list.filter((r) => r.initial === "present_deleted").length;
    const transient = transientByEntity.get(ent) ?? 0;
    const tombstoned = list.filter((r) => r.inFtTombstones).length;
    if (list.length > 0 || transient > 0) {
      console.log(
        `${ent}: net_recreated=${list.length} (from_missing=${fromMissing}, from_soft_deleted=${fromDeleted}${
          ent === "financial_transaction" ? `, in_local_tombstones=${tombstoned}` : ""
        }), transient_created_then_deleted=${transient}`,
      );
      const examples = list.slice(0, 8);
      for (const ex of examples) {
        console.log(
          `  - [${ex.initial}] ${ex.entityId} | ${ex.label} | cursors ${ex.firstCursor}..${ex.lastCursor} | lastAt=${ex.lastEventAt}${
            ex.inFtTombstones ? " | IN_TOMBSTONES" : ""
          }`,
        );
      }
    }
  }

  // Compare with the previous dry run's definition of net stale overwrites.
  const seenForComparison = new Set(receiptRows.map((r) => r.mutation_id));
  const previousScope = new Set([
    "document", "letter", "financial_transaction", "email_thread",
    "crm_activity", "contact", "meeting",
  ]);
  const lastUpserts = new Map<string, FeedEvent>();
  for (const ev of events) {
    if (seenForComparison.has(ev.mutation_id)) continue;
    seenForComparison.add(ev.mutation_id);
    if (ev.operation !== "delete" && previousScope.has(ev.entity)) {
      lastUpserts.set(ev.entity + ":" + ev.entity_id, ev);
    }
  }
  const comparison: Record<string, { rows: number; stale: number; keptDeleted: number; other: number }> = {};
  for (const [key, ev] of lastUpserts) {
    const local = initialStates.get(key)?.updatedAt;
    const at = resolvePeerEventUpdatedAt({
      payload: ev.payload ?? {},
      createdAt: new Date(ev.created_at),
    });
    if (!local || local.getTime() <= at.getTime()) continue;
    const c = comparison[ev.entity] ?? { rows: 0, stale: 0, keptDeleted: 0, other: 0 };
    c.rows++;
    const decision = eventDecisions.get(ev.cursor);
    if (decision === "stale") c.stale++;
    else if (decision === "keptDeleted") c.keptDeleted++;
    else c.other++;
    comparison[ev.entity] = c;
  }
  console.log("\n=== PREVIOUS NET STALE OVERWRITES (final queued upsert older than initial local row) ===");
  console.log(JSON.stringify(comparison));

  let totalStale = 0;
  let remainingOverwrites = 0;
  for (const s of statsByEntity.values()) {
    totalStale += s.skippedStale;
    remainingOverwrites += s.wouldOverwriteNewerLocal;
  }
  console.log("Total stale skipped: " + totalStale);
  console.log("Older events not skipped by timestamp check: " + remainingOverwrites);
  let recreated = 0;
  for (const list of netRecreatedByEntity.values()) recreated += list.length;
  console.log("Total net recreated/revived: " + recreated);
  console.log(
    "Legacy non-codebase location snapshots accepted by peer replay: " +
      legacyLocationEvents.length,
  );
  for (const item of legacyLocationEvents) {
    console.log(
      "  - cursor " + item.cursor + " project/" + item.entityId + " type=" + item.type,
    );
  }

  console.log("\n=== STALE DELETES WHOSE ROW REMAINS ACTIVE ===");
  const remainingStaleDeletes: Record<string, string[]> = {};
  for (const [key, d] of staleDeletes) {
    if (simStates.get(key)?.status !== "present_active") continue;
    (remainingStaleDeletes[d.entity] ??= []).push(d.entityId + "@" + d.cursor);
  }
  console.log(JSON.stringify(remainingStaleDeletes));

  // Confirm DB cursor was NOT modified
  const afterState = (await db.execute(
    sql`SELECT after_cursor FROM core_sync_event_replication_state WHERE workspace_id = ${workspaceId} LIMIT 1`,
  )) as unknown as { after_cursor: number | string }[];
  console.log(`\nRead-only check: local after_cursor is still ${String(afterState[0]?.after_cursor)}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
