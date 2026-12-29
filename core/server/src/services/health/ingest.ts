import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

import {
  HEALTH_MAX_BATCH_BYTES,
  HEALTH_MAX_BATCH_RECORDS,
  healthBatchHeaderSchema,
  healthRecordSchema,
  type HealthBatchHeader,
  type HealthRecord,
} from "@backsteros/contracts";

import { ensurePartitions, healthDb, monthKey, rememberPartitions, type HealthTx } from "./db.js";
import { rebuildDerivedSleep } from "./sleep.js";
import { dayRanges, recomputeDailySummary } from "./summary.js";
import { addDays, amsterdamOffsetMinutes, isValidDay, localDate } from "./time.js";
import { HK, SUMMARY_SAMPLE_TYPES } from "./types.js";

/** Cap on the decompressed body, against gzip bombs. */
export const HEALTH_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;

/** Errors carry only a fixed message and an optional record index, never values. */
export class HealthIngestError extends Error {
  constructor(
    readonly status: 400 | 409 | 413,
    readonly code: string,
    message: string,
    readonly index?: number,
    readonly field?: string,
  ) {
    super(message);
  }
}

export type HealthBatchResult = {
  ack: true;
  idempotencyKey: string;
  records: number;
  inserted: number;
  duplicates: number;
  deleted: number;
  dailyStats: number;
  affectedDays: string[];
};

export function decodeBody(raw: Buffer, encoding: string | undefined): Buffer {
  if (raw.byteLength > HEALTH_MAX_BATCH_BYTES) {
    throw new HealthIngestError(413, "payload_too_large", "Batch exceeds 1 MiB");
  }
  const enc = (encoding ?? "identity").trim().toLowerCase();
  if (enc === "" || enc === "identity") return raw;
  if (enc !== "gzip") throw new HealthIngestError(400, "unsupported_encoding", "Unsupported Content-Encoding");
  try {
    return gunzipSync(raw, { maxOutputLength: HEALTH_MAX_DECOMPRESSED_BYTES });
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new HealthIngestError(413, "payload_too_large", "Decompressed batch is too large");
    }
    throw new HealthIngestError(400, "invalid_gzip", "Invalid gzip body");
  }
}

const ALIASES: Record<string, string> = { tz_offset_minutes: "utc_offset_minutes" };

function normalize(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const snake = k.replace(/[A-Z]/g, (ch) => "_" + ch.toLowerCase());
    const key = ALIASES[snake] ?? snake;
    if (key in out && ALIASES[snake]) continue;
    out[key] = v;
  }
  if (out.kind === "daily_statistic") out.kind = "daily_stat";
  return out;
}

function invalid(index: number, issues: { path: (string | number)[] }[]): HealthIngestError {
  const field = issues[0]?.path[0];
  return new HealthIngestError(400, "invalid_record", "Invalid health record", index, field == null ? undefined : String(field));
}

export function parseBatch(body: Buffer, contentType: string | undefined): { header: HealthBatchHeader; records: HealthRecord[] } {
  const text = body.toString("utf8");
  const ct = (contentType ?? "").toLowerCase();
  let header: HealthBatchHeader = { kind: "batch" };
  let items: unknown[];
  const trimmed = text.trimStart();
  const isNdjson = ct.includes("ndjson") || ct.includes("jsonl") || ct.includes("x-jsonlines");
  try {
    if (isNdjson) {
      items = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
      }
      if (Array.isArray(parsed)) items = parsed;
      else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { records?: unknown }).records)) {
        const { records, ...rest } = parsed as { records: unknown[] };
        const h = healthBatchHeaderSchema.safeParse({ ...normalize(rest), kind: "batch" });
        if (!h.success) throw invalid(-1, h.error.issues);
        header = h.data;
        items = records;
      } else items = [parsed];
    }
  } catch (error) {
    if (error instanceof HealthIngestError) throw error;
    throw new HealthIngestError(400, "invalid_json", "Body is not valid JSON or NDJSON");
  }
  if (items.length > HEALTH_MAX_BATCH_RECORDS + 1) {
    throw new HealthIngestError(413, "too_many_records", "Batch exceeds 5000 records");
  }
  const records: HealthRecord[] = [];
  items.forEach((item, i) => {
    const obj = normalize(item);
    if (!obj) throw invalid(i, []);
    if (obj.kind === "batch") {
      const h = healthBatchHeaderSchema.safeParse(obj);
      if (!h.success) throw invalid(i, h.error.issues);
      header = h.data;
      return;
    }
    const r = healthRecordSchema.safeParse(obj);
    if (!r.success) throw invalid(i, r.error.issues);
    checkRecord(r.data, i);
    const rec = r.data as { start_at?: string | null; end_at?: string | null };
    if (rec.start_at) rec.start_at = new Date(rec.start_at).toISOString();
    if (rec.end_at) rec.end_at = new Date(rec.end_at).toISOString();
    records.push(r.data);
  });
  if (records.length > HEALTH_MAX_BATCH_RECORDS) {
    throw new HealthIngestError(413, "too_many_records", "Batch exceeds 5000 records");
  }
  return { header, records };
}

const MIN_TS = Date.UTC(2000, 0, 1);

function checkRecord(r: HealthRecord, i: number): void {
  const maxTs = Date.now() + 2 * 86400000;
  const inRange = (s: string | null | undefined) => {
    if (!s) return true;
    const t = Date.parse(s);
    return t >= MIN_TS && t <= maxTs;
  };
  if (r.kind === "sample" || r.kind === "workout" || r.kind === "sleep") {
    if (!inRange(r.start_at)) throw invalid(i, [{ path: ["start_at"] }]);
    if (!inRange(r.end_at) || (r.end_at && Date.parse(r.end_at) < Date.parse(r.start_at))) {
      throw invalid(i, [{ path: ["end_at"] }]);
    }
  }
  if (r.kind === "daily_stat") {
    const d = r.local_date ?? (r.start_at ? localDate(new Date(r.start_at)) : "");
    if (!isValidDay(d) || !inRange(d + "T12:00:00Z")) throw invalid(i, [{ path: ["local_date"] }]);
  }
}

function offsetOf(r: { utc_offset_minutes?: number | null; start_at: string }): number {
  return r.utc_offset_minutes ?? amsterdamOffsetMinutes(new Date(r.start_at));
}

function deviceOf(d: unknown): unknown {
  return typeof d === "string" ? { name: d } : (d ?? null);
}

const j = (tx: HealthTx, v: unknown) => tx.json(JSON.parse(JSON.stringify(v)));

export async function bindHealthWorkspace(tx: HealthTx, workspaceId: string): Promise<boolean> {
  const configured = process.env.HEALTH_WORKSPACE_ID?.trim();
  if (configured) return configured === workspaceId;
  await tx`insert into health_config (key, value) values ('workspace_id', ${workspaceId}) on conflict do nothing`;
  const [row] = await tx`select value from health_config where key = 'workspace_id'`;
  return row?.value === workspaceId;
}

export async function healthWorkspaceMatches(workspaceId: string): Promise<boolean> {
  const configured = process.env.HEALTH_WORKSPACE_ID?.trim();
  if (configured) return configured === workspaceId;
  const sql = await healthDb();
  const [row] = await sql`select value from health_config where key = 'workspace_id'`;
  return !row || row.value === workspaceId;
}

export async function ingestHealthBatch(input: {
  workspaceId: string;
  apiKeyId: string | null;
  idempotencyKey: string;
  body: Buffer;
  contentType?: string;
  query?: Partial<Omit<HealthBatchHeader, "kind">>;
}): Promise<{ result: HealthBatchResult; replayed: boolean }> {
  const payloadHash = createHash("sha256").update(input.body).digest("hex");
  const sql = await healthDb();

  const replay = async (db: HealthTx | typeof sql) => {
    const [row] = await db`select payload_hash, response from ingest_batches where idempotency_key = ${input.idempotencyKey}`;
    if (!row) return null;
    if (row.payload_hash !== payloadHash) {
      throw new HealthIngestError(409, "idempotency_conflict", "Idempotency-Key was used with a different body");
    }
    const r = row.response as HealthBatchResult;
    // jsonb reorders keys; return them in the original order.
    return {
      ack: r.ack,
      idempotencyKey: r.idempotencyKey,
      records: r.records,
      inserted: r.inserted,
      duplicates: r.duplicates,
      deleted: r.deleted,
      dailyStats: r.dailyStats,
      affectedDays: r.affectedDays,
    };
  };
  const early = await replay(sql);
  if (early) return { result: early, replayed: true };

  const parsed = parseBatch(input.body, input.contentType);
  const header = { ...parsed.header, ...input.query };
  const records = parsed.records;
  const months = new Set<string>();

  const out = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('backsteros-health-ingest'))`;
    const again = await replay(tx);
    if (again) return { result: again, replayed: true };
    if (!(await bindHealthWorkspace(tx, input.workspaceId))) {
      throw new HealthIngestError(409, "workspace_mismatch", "Health data belongs to another workspace");
    }

    const samples = records.filter((r): r is Extract<HealthRecord, { kind: "sample" }> => r.kind === "sample");
    const workouts = records.filter((r): r is Extract<HealthRecord, { kind: "workout" }> => r.kind === "workout");
    const sleeps = records.filter((r): r is Extract<HealthRecord, { kind: "sleep" }> => r.kind === "sleep");
    const stats = records.filter((r): r is Extract<HealthRecord, { kind: "daily_stat" }> => r.kind === "daily_stat");
    const dels = records.filter((r): r is Extract<HealthRecord, { kind: "deletion" }> => r.kind === "deletion");

    const days = new Set<string>();
    const sleepDays = new Set<string>();
    const sync = new Map<string, { end: number; rows: number; deleted: number }>();
    const touch = (type: string, end: Date | null, rows: number, deleted: number) => {
      const s = sync.get(type) ?? { end: 0, rows: 0, deleted: 0 };
      if (end) s.end = Math.max(s.end, end.getTime());
      s.rows += rows;
      s.deleted += deleted;
      sync.set(type, s);
    };
    const markSample = (type: string, start: Date) => {
      const d = localDate(start);
      if (type === HK.sleep) sleepDays.add(d);
      else if (SUMMARY_SAMPLE_TYPES.has(type)) {
        days.add(d);
        if (type !== HK.weight) days.add(addDays(d, 1));
      }
    };

    let inserted = 0;
    let deleted = 0;

    if (dels.length) {
      const fresh = await tx`
        insert into deletions (hk_uuid, type)
        select hk_uuid, type from jsonb_to_recordset(${j(tx, dels)}) as x(hk_uuid uuid, type text)
        on conflict (hk_uuid) do nothing
        returning hk_uuid, type`;
      deleted = fresh.length;
      const ids = fresh.map((r) => String(r.hk_uuid));
      if (ids.length) {
        const s = await tx`update samples set deleted_at = now() where hk_uuid = any(${ids}::uuid[]) and deleted_at is null returning type, start_at`;
        for (const r of s) {
          markSample(String(r.type), r.start_at as Date);
          touch(String(r.type), null, 0, 1);
        }
        const w = await tx`update workouts set deleted_at = now() where hk_uuid = any(${ids}::uuid[]) and deleted_at is null returning start_at`;
        for (const r of w) {
          days.add(localDate(r.start_at as Date));
          touch(HK.workout, null, 0, 1);
        }
        const sl = await tx`update sleep_sessions set deleted_at = now() where hk_uuid = any(${ids}::uuid[]) and deleted_at is null returning sleep_date::text as d`;
        for (const r of sl) {
          days.add(String(r.d));
          touch(HK.sleep, null, 0, 1);
        }
      }
    }

    if (samples.length) {
      const rows = samples.map((r) => {
        months.add(monthKey(new Date(r.start_at)));
        return {
          hk_uuid: r.hk_uuid,
          type: r.type,
          sample_kind: r.sample_kind ?? (r.category_value != null || r.type.startsWith("HKCategory") ? "category" : "quantity"),
          value: r.value ?? null,
          category_value: r.category_value ?? null,
          unit: r.unit ?? null,
          start_at: r.start_at,
          end_at: r.end_at ?? r.start_at,
          utc_offset_minutes: offsetOf(r),
          source_name: r.source_name ?? null,
          source_bundle_id: r.source_bundle_id ?? null,
          device: deviceOf(r.device),
          metadata: r.metadata ?? null,
          workout_hk_uuid: r.workout_hk_uuid ?? null,
        };
      });
      await ensurePartitions(tx, months);
      const cols = "hk_uuid, type, sample_kind, value, category_value, unit, start_at, end_at, utc_offset_minutes, source_name, source_bundle_id, device, metadata, workout_hk_uuid";
      const res = await tx.unsafe(
        "insert into samples (" + cols + ", deleted_at) select " +
          cols.split(", ").map((c) => "x." + c).join(", ") +
          ", d.deleted_at from jsonb_to_recordset($1::jsonb) as x(hk_uuid uuid, type text, sample_kind text, value float8," +
          " category_value integer, unit text, start_at timestamptz, end_at timestamptz, utc_offset_minutes smallint," +
          " source_name text, source_bundle_id text, device jsonb, metadata jsonb, workout_hk_uuid uuid)" +
          " left join deletions d on d.hk_uuid = x.hk_uuid" +
          " on conflict (hk_uuid, start_at) do nothing returning type, start_at, end_at, deleted_at",
        [j(tx, rows) as never],
      );
      inserted += res.length;
      for (const r of res) {
        const type = String(r.type);
        touch(type, r.end_at as Date, 1, r.deleted_at ? 1 : 0);
        if (!r.deleted_at) markSample(type, r.start_at as Date);
      }
    }

    if (workouts.length) {
      const rows = workouts.map((r) => ({
        hk_uuid: r.hk_uuid,
        activity_type: String(r.activity_type),
        start_at: r.start_at,
        end_at: r.end_at,
        utc_offset_minutes: offsetOf(r),
        duration_s: r.duration_s ?? (Date.parse(r.end_at) - Date.parse(r.start_at)) / 1000,
        total_energy_kcal: r.total_energy_kcal ?? null,
        total_distance_m: r.total_distance_m ?? null,
        source_name: r.source_name ?? null,
        source_bundle_id: r.source_bundle_id ?? null,
        device: deviceOf(r.device),
        metadata: r.metadata ?? null,
        events: r.events ?? null,
        statistics: r.statistics ?? null,
      }));
      const res = await tx`
        insert into workouts (hk_uuid, activity_type, start_at, end_at, utc_offset_minutes, duration_s, total_energy_kcal,
          total_distance_m, source_name, source_bundle_id, device, metadata, events, statistics, deleted_at)
        select x.hk_uuid, x.activity_type, x.start_at, x.end_at, x.utc_offset_minutes, x.duration_s, x.total_energy_kcal,
          x.total_distance_m, x.source_name, x.source_bundle_id, x.device, x.metadata, x.events, x.statistics, d.deleted_at
        from jsonb_to_recordset(${j(tx, rows)}) as x(hk_uuid uuid, activity_type text, start_at timestamptz, end_at timestamptz,
          utc_offset_minutes smallint, duration_s float8, total_energy_kcal float8, total_distance_m float8,
          source_name text, source_bundle_id text, device jsonb, metadata jsonb, events jsonb, statistics jsonb)
        left join deletions d on d.hk_uuid = x.hk_uuid
        on conflict (hk_uuid) do nothing
        returning start_at, end_at, deleted_at`;
      inserted += res.length;
      for (const r of res) {
        touch(HK.workout, r.end_at as Date, 1, r.deleted_at ? 1 : 0);
        if (!r.deleted_at) days.add(localDate(r.start_at as Date));
      }
    }

    if (sleeps.length) {
      const rows = sleeps.map((r) => ({
        hk_uuid: r.hk_uuid,
        start_at: r.start_at,
        end_at: r.end_at,
        utc_offset_minutes: r.utc_offset_minutes ?? amsterdamOffsetMinutes(new Date(r.end_at)),
        sleep_date: localDate(new Date(r.end_at)),
        in_bed_s: r.in_bed_s ?? null,
        asleep_s: r.asleep_s ?? null,
        awake_s: r.awake_s ?? null,
        core_s: r.core_s ?? null,
        deep_s: r.deep_s ?? null,
        rem_s: r.rem_s ?? null,
        unspecified_s: r.unspecified_s ?? null,
        source_name: r.source_name ?? null,
        source_bundle_id: r.source_bundle_id ?? null,
        sample_uuids: r.sample_uuids ?? [],
        metadata: r.metadata ?? null,
      }));
      const res = await tx`
        insert into sleep_sessions (id, hk_uuid, origin, start_at, end_at, utc_offset_minutes, sleep_date, in_bed_s, asleep_s,
          awake_s, core_s, deep_s, rem_s, unspecified_s, source_name, source_bundle_id, sample_uuids, metadata, deleted_at)
        select x.hk_uuid, x.hk_uuid, 'device', x.start_at, x.end_at, x.utc_offset_minutes, x.sleep_date, x.in_bed_s, x.asleep_s,
          x.awake_s, x.core_s, x.deep_s, x.rem_s, x.unspecified_s, x.source_name, x.source_bundle_id, x.sample_uuids, x.metadata, d.deleted_at
        from jsonb_to_recordset(${j(tx, rows)}) as x(hk_uuid uuid, start_at timestamptz, end_at timestamptz,
          utc_offset_minutes smallint, sleep_date date, in_bed_s float8, asleep_s float8, awake_s float8, core_s float8,
          deep_s float8, rem_s float8, unspecified_s float8, source_name text, source_bundle_id text, sample_uuids uuid[], metadata jsonb)
        left join deletions d on d.hk_uuid = x.hk_uuid
        on conflict (hk_uuid) do nothing
        returning sleep_date::text as d, end_at, deleted_at`;
      inserted += res.length;
      for (const r of res) {
        touch(HK.sleep, r.end_at as Date, 1, r.deleted_at ? 1 : 0);
        if (!r.deleted_at) days.add(String(r.d));
      }
    }

    let dailyStats = 0;
    if (stats.length) {
      const now = new Date().toISOString();
      const latest = new Map<string, { type: string; local_date: string; stat: string; value: number; unit: string | null; computed_at: string }>();
      for (const r of stats) {
        const row = {
          type: r.type,
          local_date: r.local_date ?? localDate(new Date(r.start_at!)),
          stat: r.stat ?? "sum",
          value: r.value,
          unit: r.unit ?? null,
          computed_at: r.computed_at ?? now,
        };
        const k = row.type + "|" + row.local_date + "|" + row.stat;
        const prev = latest.get(k);
        if (!prev || Date.parse(row.computed_at) >= Date.parse(prev.computed_at)) latest.set(k, row);
      }
      const res = await tx`
        insert into daily_statistics (type, local_date, stat, value, unit, computed_at)
        select type, local_date, stat, value, unit, computed_at
        from jsonb_to_recordset(${j(tx, [...latest.values()])}) as x(type text, local_date date, stat text, value float8, unit text, computed_at timestamptz)
        on conflict (type, local_date, stat) do update set value = excluded.value, unit = excluded.unit,
          computed_at = excluded.computed_at, updated_at = now()
        where daily_statistics.computed_at <= excluded.computed_at
        returning type, local_date::text as d`;
      dailyStats = res.length;
      for (const r of res) {
        days.add(String(r.d));
        touch(String(r.type), null, 0, 0);
      }
    }

    for (const [from, to] of dayRanges(sleepDays, 2)) {
      for (const d of await rebuildDerivedSleep(tx, from, to)) days.add(d);
    }
    await recomputeDailySummary(tx, days);

    if (header.type && !sync.has(header.type)) touch(header.type, null, 0, 0);
    if (sync.size) {
      const rows = [...sync].map(([type, s]) => ({
        type,
        last_sample_end_at: s.end ? new Date(s.end).toISOString() : null,
        row_count: s.rows,
        deleted_count: s.deleted,
        backfill_complete: Boolean(header.backfill_complete && (!header.type || header.type === type)),
        last_backfill_month: header.backfill && header.month && (!header.type || header.type === type) ? header.month : null,
      }));
      await tx`
        insert into sync_state (type, last_sample_end_at, row_count, deleted_count, backfill_complete, last_backfill_month)
        select type, last_sample_end_at, row_count, deleted_count, backfill_complete, last_backfill_month
        from jsonb_to_recordset(${j(tx, rows)}) as x(type text, last_sample_end_at timestamptz, row_count bigint,
          deleted_count bigint, backfill_complete boolean, last_backfill_month text)
        on conflict (type) do update set
          last_sample_end_at = greatest(sync_state.last_sample_end_at, excluded.last_sample_end_at),
          last_batch_at = now(),
          row_count = sync_state.row_count + excluded.row_count,
          deleted_count = sync_state.deleted_count + excluded.deleted_count,
          backfill_complete = sync_state.backfill_complete or excluded.backfill_complete,
          last_backfill_month = coalesce(excluded.last_backfill_month, sync_state.last_backfill_month)`;
    }

    const result: HealthBatchResult = {
      ack: true,
      idempotencyKey: input.idempotencyKey,
      records: records.length,
      inserted,
      duplicates: samples.length + workouts.length + sleeps.length - inserted,
      deleted,
      dailyStats,
      affectedDays: [...days].sort(),
    };
    await tx`
      insert into ingest_batches (idempotency_key, api_key_id, device_id, payload_hash, backfill, record_count,
        inserted, duplicates, deleted, response)
      values (${input.idempotencyKey}, ${input.apiKeyId}, ${header.device_id ?? null}, ${payloadHash},
        ${Boolean(header.backfill)}, ${records.length}, ${inserted}, ${result.duplicates}, ${deleted}, ${j(tx, result)})`;
    return { result, replayed: false };
  });
  rememberPartitions(months);
  return out as { result: HealthBatchResult; replayed: boolean };
}
