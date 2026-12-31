/**
 * Apply queued peer sync events to a scratch copy of the local database,
 * using the real applyPeerSyncEvent path, and report every rejection.
 * Refuses to run unless DATABASE_URL points at a database whose name
 * contains "dryrun".
 */
import { sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { applyPeerSyncEvent } from "../services/core-replication/sync-event-replication.js";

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

async function main() {
  const url = process.env.DATABASE_URL ?? "";
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("dryrun")) {
    throw new Error("Refusing: DATABASE_URL must target a *dryrun* database, got " + dbName);
  }
  const workspaceId = process.env.DRY_RUN_WORKSPACE_ID ?? "ws_legacy_default";
  const peerUrl = process.env.CORE_REPLICATION_PEER_URL!;
  const secret = process.env.CORE_REPLICATION_SECRET!;
  const state = (await db.execute(
    sql`SELECT after_cursor FROM core_sync_event_replication_state WHERE workspace_id = ${workspaceId}`,
  )) as unknown as { after_cursor: number | string }[];
  let after = Number(process.env.DRY_RUN_AFTER ?? state[0]?.after_cursor ?? 0);
  const start = after;
  const events: FeedEvent[] = [];
  let tip = 0;
  for (;;) {
    const u = new URL(peerUrl + "/internal/core-replication/sync-events");
    u.searchParams.set("workspace_id", workspaceId);
    u.searchParams.set("after", String(after));
    u.searchParams.set("limit", "500");
    const resp = await fetch(u, { headers: { Authorization: "Bearer " + secret } });
    if (!resp.ok) throw new Error("peer fetch " + resp.status);
    const page = (await resp.json()) as { last_sync_id: number; events: FeedEvent[] };
    tip = page.last_sync_id;
    if (!page.events.length) break;
    for (const ev of page.events) {
      events.push(ev);
      after = ev.cursor;
    }
  }
  const counts: Record<string, number> = {};
  const failures: { cursor: number; entity: string; id: string; op: string; error: string }[] = [];
  for (const ev of events) {
    try {
      const result = await applyPeerSyncEvent(workspaceId, {
        cursor: ev.cursor,
        mutationId: ev.mutation_id,
        deviceId: ev.device_id,
        entity: ev.entity,
        entityId: ev.entity_id,
        operation: ev.operation,
        payload: ev.payload ?? {},
        createdAt: new Date(ev.created_at),
      } as never);
      counts[result] = (counts[result] ?? 0) + 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push({ cursor: ev.cursor, entity: ev.entity, id: ev.entity_id, op: ev.operation, error: msg });
      counts.rejected = (counts.rejected ?? 0) + 1;
    }
  }
  console.log("scratch db: " + dbName);
  console.log("range: " + (start + 1) + ".." + after + " tip=" + tip + " events=" + events.length);
  console.log("results: " + JSON.stringify(counts));
  console.log("rejections: " + failures.length);
  for (const f of failures) {
    console.log("  - " + f.cursor + " " + f.op + " " + f.entity + "/" + f.id + ": " + f.error);
  }
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
