import type { AuthContext } from "../../middleware/auth.js";
import { healthDb } from "./db.js";
import { addDays, dayStart, localDate } from "./time.js";
import { HK, sourceKey, toBpm, toKcal, toMeters, toMinutes, toMs } from "./types.js";

const iso = (v: unknown) => (v == null ? null : (v as Date).toISOString());
const num = (v: unknown) => (v == null ? null : Number(v));
const str = (v: unknown) => (v == null ? null : String(v));

export async function auditHealthRead(
  auth: AuthContext,
  entry: { route: string; from?: string; to?: string; target?: string; rowCount: number },
): Promise<void> {
  const sql = await healthDb();
  await sql`
    insert into read_audit (auth_kind, api_key_id, api_key_name, route, range_from, range_to, target, row_count)
    values (${auth.kind}, ${auth.apiKeyId}, ${auth.apiKeyName ?? null}, ${entry.route},
      ${entry.from ?? null}, ${entry.to ?? null}, ${entry.target ?? null}, ${entry.rowCount})`;
}

export async function listHealthAudit(limit: number) {
  const sql = await healthDb();
  const rows = await sql`select * from read_audit order by id desc limit ${limit}`;
  return rows.map((r) => ({
    id: Number(r.id),
    at: iso(r.at),
    authKind: r.auth_kind,
    apiKeyId: r.api_key_id,
    apiKeyName: r.api_key_name,
    route: r.route,
    from: r.range_from,
    to: r.range_to,
    target: r.target,
    rowCount: r.row_count,
  }));
}

export async function getHealthSyncState() {
  const sql = await healthDb();
  const rows = await sql`select * from sync_state order by type`;
  const [last] = await sql`select max(received_at) as at from ingest_batches`;
  const [def] = await sql`select count(*)::int as n from samples_default`;
  return {
    types: rows.map((r) => ({
      type: String(r.type),
      lastSampleEndAt: iso(r.last_sample_end_at),
      lastBatchAt: iso(r.last_batch_at)!,
      backfillComplete: Boolean(r.backfill_complete),
      lastBackfillMonth: str(r.last_backfill_month),
      rowCount: Number(r.row_count),
      deletedCount: Number(r.deleted_count),
    })),
    lastBatchAt: iso(last?.at),
    defaultPartitionRows: Number(def?.n ?? 0),
  };
}

type DaySample = { value: number; unit: string | null; source_name: string | null; source_bundle_id: string | null };

/** Average of one source's readings, the source with the most readings that day. */
export function dayAverage(samples: DaySample[], conv: (v: number, unit: string | null) => number): number | null {
  const groups = new Map<string, DaySample[]>();
  for (const s of samples) {
    if (!(s.value > 0)) continue;
    const k = sourceKey(s);
    const list = groups.get(k);
    if (list) list.push(s);
    else groups.set(k, [s]);
  }
  let best: DaySample[] = [];
  for (const [, g] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (g.length > best.length) best = g;
  }
  if (!best.length) return null;
  return best.reduce((a, s) => a + conv(s.value, s.unit), 0) / best.length;
}

const EXTRA_STATS = [HK.basalEnergy, HK.walkingRunningDistance, HK.exerciseTime];

/**
 * Extras read alongside daily_summary, so no backfill is needed: Apple's own
 * daily totals for basal energy, distance and exercise time, and whole-day
 * resting HR and HRV. The stored restingHr and hrvMs stay overnight only.
 */
async function dailyExtras(from: string, to: string) {
  const sql = await healthDb();
  const stats = await sql`
    select type, local_date::text as d, value, unit from daily_statistics
    where type = any(${EXTRA_STATS}::text[]) and stat = 'sum'
      and local_date >= ${from}::date and local_date <= ${to}::date`;
  const samples = await sql`
    select type, value, unit, start_at, source_name, source_bundle_id from samples
    where type = any(${[HK.restingHr, HK.hrv]}::text[])
      and start_at >= ${dayStart(from)} and start_at < ${dayStart(addDays(to, 1))}
      and deleted_at is null and value is not null`;

  const statBy = new Map<string, { value: number; unit: string | null }>();
  for (const r of stats) statBy.set(String(r.d) + "|" + String(r.type), { value: Number(r.value), unit: str(r.unit) });
  const sampleBy = new Map<string, DaySample[]>();
  for (const r of samples) {
    const k = localDate(r.start_at as Date) + "|" + String(r.type);
    const s: DaySample = {
      value: Number(r.value),
      unit: str(r.unit),
      source_name: str(r.source_name),
      source_bundle_id: str(r.source_bundle_id),
    };
    const list = sampleBy.get(k);
    if (list) list.push(s);
    else sampleBy.set(k, [s]);
  }
  const stat = (d: string, type: string, conv: (v: number, unit: string | null) => number) => {
    const r = statBy.get(d + "|" + type);
    return r ? conv(r.value, r.unit) : null;
  };
  return (d: string) => ({
    basalEnergyKcal: stat(d, HK.basalEnergy, toKcal),
    walkingRunningDistanceM: stat(d, HK.walkingRunningDistance, toMeters),
    exerciseMinutes: stat(d, HK.exerciseTime, toMinutes),
    dayRestingHr: dayAverage(sampleBy.get(d + "|" + HK.restingHr) ?? [], toBpm),
    dayHrvMs: dayAverage(sampleBy.get(d + "|" + HK.hrv) ?? [], toMs),
  });
}

export async function listDailySummaries(from: string, to: string) {
  const sql = await healthDb();
  const rows = await sql`
    select *, local_date::text as d from daily_summary
    where local_date >= ${from}::date and local_date <= ${to}::date order by local_date`;
  if (!rows.length) return [];
  const extras = await dailyExtras(from, to);
  return rows.map((r) => ({
    date: String(r.d),
    sleep: {
      asleepS: num(r.sleep_asleep_s),
      inBedS: num(r.sleep_in_bed_s),
      awakeS: num(r.sleep_awake_s),
      coreS: num(r.sleep_core_s),
      deepS: num(r.sleep_deep_s),
      remS: num(r.sleep_rem_s),
      unspecifiedS: num(r.sleep_unspecified_s),
      startAt: iso(r.sleep_start_at),
      endAt: iso(r.sleep_end_at),
      source: str(r.sleep_source),
    },
    restingHr: num(r.resting_hr),
    hrvMs: num(r.hrv_sdnn_ms),
    hrvSource: str(r.hrv_source),
    hrvMethod: str(r.hrv_method),
    steps: num(r.steps),
    activeEnergyKcal: num(r.active_energy_kcal),
    weightKg: num(r.weight_kg),
    dietaryEnergyKcal: num(r.dietary_energy_kcal),
    proteinG: num(r.protein_g),
    workoutCount: Number(r.workout_count),
    workoutMinutes: Number(r.workout_minutes),
    recoveryScore: num(r.recovery_score),
    scoreVersion: str(r.score_version),
    recoveryBaselineDays: num(r.recovery_baseline_days),
    hrvBaseline30d: num(r.hrv_baseline_30d),
    restingHrBaseline30d: num(r.resting_hr_baseline_30d),
    ...extras(String(r.d)),
    updatedAt: iso(r.updated_at)!,
  }));
}

type Row = Record<string, unknown>;

async function withHeartRate(w: Row, maxSamples: number) {
  const sql = await healthDb();
  const start = w.start_at as Date;
  const end = w.end_at as Date;
  const rows = await sql`
    select start_at, value, unit, source_bundle_id, source_name, workout_hk_uuid from samples
    where type = ${HK.heartRate} and start_at >= ${start} and start_at <= ${end}
      and deleted_at is null and value is not null
    order by start_at`;
  const linked = rows.filter((r) => r.workout_hk_uuid === w.hk_uuid);
  const same = rows.filter((r) => w.source_bundle_id && r.source_bundle_id === w.source_bundle_id);
  const use = linked.length ? linked : same.length ? same : rows;
  const points = use.map((r) => ({ at: iso(r.start_at)!, bpm: toBpm(Number(r.value), str(r.unit)) }));
  const step = points.length > maxSamples ? Math.ceil(points.length / maxSamples) : 1;
  const bpms = points.map((p) => p.bpm);
  return {
    hkUuid: String(w.hk_uuid),
    activityType: String(w.activity_type),
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    utcOffsetMinutes: Number(w.utc_offset_minutes),
    durationS: Number(w.duration_s),
    totalEnergyKcal: num(w.total_energy_kcal),
    totalDistanceM: num(w.total_distance_m),
    sourceName: str(w.source_name),
    sourceBundleId: str(w.source_bundle_id),
    device: w.device ?? null,
    metadata: w.metadata ?? null,
    events: w.events ?? null,
    statistics: w.statistics ?? null,
    heartRate: {
      count: points.length,
      avg: bpms.length ? bpms.reduce((a, b) => a + b, 0) / bpms.length : null,
      min: bpms.length ? bpms.reduce((a, b) => Math.min(a, b)) : null,
      max: bpms.length ? bpms.reduce((a, b) => Math.max(a, b)) : null,
      samples: step === 1 ? points : points.filter((_, i) => i % step === 0),
      truncated: step > 1,
    },
  };
}

export const HEALTH_MAX_WORKOUTS = 200;

export async function listHealthWorkouts(from: string, to: string) {
  const sql = await healthDb();
  const rows = await sql`
    select * from workouts
    where start_at >= ${dayStart(from)} and start_at < ${dayStart(addDays(to, 1))} and deleted_at is null
    order by start_at limit ${HEALTH_MAX_WORKOUTS + 1}`;
  const page = rows.slice(0, HEALTH_MAX_WORKOUTS);
  const workouts = [];
  for (const w of page) workouts.push(await withHeartRate(w, 300));
  return { workouts, truncated: rows.length > HEALTH_MAX_WORKOUTS };
}

export async function getHealthWorkout(hkUuid: string) {
  const sql = await healthDb();
  const [w] = await sql`select * from workouts where hk_uuid = ${hkUuid} and deleted_at is null`;
  return w ? withHeartRate(w, 20000) : null;
}

export function encodeCursor(at: Date, id: string): string {
  return Buffer.from(at.toISOString() + "|" + id).toString("base64url");
}

export function decodeCursor(cursor: string): { at: Date; id: string } | null {
  const [a, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const at = new Date(a ?? "");
  if (Number.isNaN(at.getTime()) || !/^[0-9a-f-]{36}$/i.test(id ?? "")) return null;
  return { at, id: id! };
}

export async function listHealthSamples(q: {
  type: string;
  from: string;
  to: string;
  limit: number;
  cursor: { at: Date; id: string } | null;
}) {
  const sql = await healthDb();
  const start = dayStart(q.from);
  const end = dayStart(addDays(q.to, 1));
  const after = q.cursor
    ? sql`and (start_at, hk_uuid) > (${q.cursor.at}, ${q.cursor.id}::uuid)`
    : sql``;
  const rows = await sql`
    select * from samples
    where type = ${q.type} and start_at >= ${start} and start_at < ${end} and deleted_at is null ${after}
    order by start_at, hk_uuid limit ${q.limit + 1}`;
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    samples: page.map((r) => ({
      hkUuid: String(r.hk_uuid),
      type: String(r.type),
      sampleKind: String(r.sample_kind),
      value: num(r.value),
      categoryValue: num(r.category_value),
      unit: str(r.unit),
      startAt: iso(r.start_at)!,
      endAt: iso(r.end_at)!,
      utcOffsetMinutes: Number(r.utc_offset_minutes),
      sourceName: str(r.source_name),
      sourceBundleId: str(r.source_bundle_id),
      device: r.device ?? null,
      metadata: r.metadata ?? null,
      workoutHkUuid: str(r.workout_hk_uuid),
    })),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.start_at as Date, String(last.hk_uuid)) : null,
  };
}
