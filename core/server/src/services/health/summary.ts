import type { HealthTx } from "./db.js";
import { computeRecovery, RECOVERY, type RecoveryInput } from "./recovery.js";
import { addDays, dayStart, daysBetween, localDate } from "./time.js";
import { HK, sourceKey, toBpm, toGrams, toKcal, toKg, toMs } from "./types.js";

type Sample = {
  type: string;
  value: number;
  unit: string | null;
  start_at: Date;
  end_at: Date;
  source_name: string | null;
  source_bundle_id: string | null;
  metadata: Record<string, unknown> | null;
};

type Sleep = {
  origin: string;
  start_at: Date;
  end_at: Date;
  d: string;
  in_bed_s: number | null;
  asleep_s: number | null;
  awake_s: number | null;
  core_s: number | null;
  deep_s: number | null;
  rem_s: number | null;
  unspecified_s: number | null;
  source_name: string | null;
  source_bundle_id: string | null;
};

function sleepLength(s: Sleep): number {
  return s.asleep_s ?? (s.end_at.getTime() - s.start_at.getTime()) / 1000;
}

/** One source per night so overlapping devices are not added together. */
function pickSleep(list: Sleep[]): Sleep[] {
  const bySource = new Map<string, Sleep[]>();
  for (const s of list) {
    const k = sourceKey(s);
    bySource.set(k, [...(bySource.get(k) ?? []), s]);
  }
  let best: Sleep[] = [];
  let bestLen = -1;
  for (const group of bySource.values()) {
    const device = group.filter((s) => s.origin === "device");
    const use = device.length ? device : group;
    const len = use.reduce((a, s) => a + sleepLength(s), 0);
    if (len > bestLen) {
      best = use;
      bestLen = len;
    }
  }
  return best;
}

function sumField(list: Sleep[], f: keyof Sleep): number | null {
  const vals = list.map((s) => s[f]).filter((v): v is number => typeof v === "number");
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
}

function hrvMethod(s: Sample): string {
  const m = s.metadata?.hrv_method ?? s.metadata?.hrvMethod;
  if (typeof m === "string" && m.trim()) return m.trim().toUpperCase().slice(0, 32);
  return s.type === HK.hrvRmssd ? "RMSSD" : "SDNN";
}

function overnight(samples: Sample[], sleep: Sleep): Sample[] {
  const start = sleep.start_at.getTime();
  const end = sleep.end_at.getTime() + RECOVERY.AFTER_WAKING_MINUTES * 60000;
  return samples.filter((s) => {
    const a = s.start_at.getTime();
    const b = s.end_at.getTime();
    if (a >= start && a <= end) return true;
    // Apple stores resting HR as one interval spanning the day.
    return s.type === HK.restingHr && a <= start && b >= sleep.end_at.getTime();
  });
}

function avg(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function dominant(samples: Sample[], key: (s: Sample) => string, prefer?: string): Sample[] {
  const groups = new Map<string, Sample[]>();
  for (const s of samples) {
    const k = key(s);
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  let best: Sample[] = [];
  for (const [, g] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (prefer && sourceKey(g[0]!) === prefer && (best.length === 0 || sourceKey(best[0]!) !== prefer)) {
      best = g;
      continue;
    }
    if (prefer && best.length && sourceKey(best[0]!) === prefer && sourceKey(g[0]!) !== prefer) continue;
    if (g.length > best.length) best = g;
  }
  return best;
}

/** Group sorted days into contiguous ranges. */
export function dayRanges(days: Iterable<string>, gap = 1): Array<[string, string]> {
  const sorted = [...new Set(days)].sort();
  const out: Array<[string, string]> = [];
  for (const d of sorted) {
    const last = out[out.length - 1];
    if (last && daysBetween(last[1], d) <= gap) last[1] = d;
    else out.push([d, d]);
  }
  return out;
}

async function recomputeRange(tx: HealthTx, from: string, to: string): Promise<void> {
  const start = dayStart(from);
  const end = dayStart(addDays(to, 1));
  const lookback = dayStart(addDays(from, -1));

  const stats = await tx`
    select type, local_date::text as d, stat, value, unit from daily_statistics
    where local_date >= ${from}::date and local_date <= ${to}::date`;
  const sleeps = (await tx`
    select origin, start_at, end_at, sleep_date::text as d, in_bed_s, asleep_s, awake_s, core_s, deep_s,
      rem_s, unspecified_s, source_name, source_bundle_id
    from sleep_sessions
    where sleep_date >= ${from}::date and sleep_date <= ${to}::date and deleted_at is null`) as unknown as Sleep[];
  const workouts = await tx`
    select start_at, duration_s from workouts
    where start_at >= ${start} and start_at < ${end} and deleted_at is null`;
  const samples = (await tx`
    select type, value, unit, start_at, end_at, source_name, source_bundle_id, metadata
    from samples
    where type = any(${[HK.restingHr, HK.hrv, HK.hrvRmssd, HK.weight]}::text[])
      and start_at >= ${lookback} and start_at < ${dayStart(addDays(to, 2))}
      and deleted_at is null and value is not null
    order by start_at`) as unknown as Sample[];

  const group = <T>(rows: readonly T[], key: (r: T) => string) => {
    const m = new Map<string, T[]>();
    for (const r of rows) {
      const k = key(r);
      const list = m.get(k);
      if (list) list.push(r);
      else m.set(k, [r]);
    }
    return m;
  };
  const statsBy = group(stats, (r) => String(r.d));
  const sleepBy = group(sleeps, (r) => r.d);
  const workBy = group(workouts, (r) => localDate(r.start_at as Date));
  const sampleBy = group(samples, (r) => localDate(r.start_at));

  const rows: Record<string, unknown>[] = [];
  const empty: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const st = statsBy.get(d) ?? [];
    const stat = (type: string, kind = "sum") => st.find((r) => r.type === type && r.stat === kind);
    const statVal = (type: string, conv: (v: number, u: string | null) => number, kind = "sum") => {
      const r = stat(type, kind);
      return r ? conv(Number(r.value), (r.unit as string | null) ?? null) : null;
    };
    const sleepList = pickSleep(sleepBy.get(d) ?? []);
    const main = [...sleepList].sort((a, b) => sleepLength(b) - sleepLength(a))[0];
    const near = [
      ...(sampleBy.get(addDays(d, -1)) ?? []),
      ...(sampleBy.get(d) ?? []),
      ...(sampleBy.get(addDays(d, 1)) ?? []),
    ];
    const night = main ? overnight(near, main) : [];
    const hrvSet = dominant(
      night.filter((s) => (s.type === HK.hrv || s.type === HK.hrvRmssd) && s.value > 0),
      (s) => sourceKey(s) + "|" + hrvMethod(s),
      main ? sourceKey(main) : undefined,
    );
    const hrvSource = hrvSet[0] ? sourceKey(hrvSet[0]) : null;
    const rhrSet = dominant(
      night.filter((s) => s.type === HK.restingHr && s.value > 0),
      sourceKey,
      hrvSource ?? (main ? sourceKey(main) : undefined),
    );
    const weights = (sampleBy.get(d) ?? []).filter((s) => s.type === HK.weight);
    const lastWeight = weights[weights.length - 1];
    const work = workBy.get(d) ?? [];

    const row = {
      local_date: d,
      sleep_asleep_s: sumField(sleepList, "asleep_s"),
      sleep_in_bed_s: sumField(sleepList, "in_bed_s"),
      sleep_awake_s: sumField(sleepList, "awake_s"),
      sleep_core_s: sumField(sleepList, "core_s"),
      sleep_deep_s: sumField(sleepList, "deep_s"),
      sleep_rem_s: sumField(sleepList, "rem_s"),
      sleep_unspecified_s: sumField(sleepList, "unspecified_s"),
      sleep_start_at: main?.start_at ?? null,
      sleep_end_at: main?.end_at ?? null,
      sleep_source: main ? (main.source_name ?? main.source_bundle_id) : null,
      resting_hr: rhrSet.length ? avg(rhrSet.map((s) => toBpm(s.value, s.unit))) : null,
      hrv_sdnn_ms: hrvSet.length ? avg(hrvSet.map((s) => toMs(s.value, s.unit))) : null,
      hrv_source: hrvSource,
      hrv_method: hrvSet[0] ? hrvMethod(hrvSet[0]) : null,
      steps: statVal(HK.steps, (v) => v),
      active_energy_kcal: statVal(HK.activeEnergy, toKcal),
      weight_kg: lastWeight
        ? toKg(lastWeight.value, lastWeight.unit)
        : (statVal(HK.weight, toKg, "most_recent") ?? statVal(HK.weight, toKg, "average")),
      dietary_energy_kcal: statVal(HK.dietaryEnergy, toKcal),
      protein_g: statVal(HK.protein, toGrams),
      workout_count: work.length,
      workout_minutes: work.reduce((a, w) => a + Number(w.duration_s), 0) / 60,
    };
    const hasData = st.length > 0 || sleepList.length > 0 || work.length > 0 || weights.length > 0;
    if (hasData) rows.push(row);
    else empty.push(d);
  }

  if (empty.length) {
    await tx`delete from daily_summary where local_date = any(${empty}::date[])`;
  }
  if (rows.length) {
    const cols = Object.keys(rows[0]!);
    const types: Record<string, string> = {
      local_date: "date",
      sleep_start_at: "timestamptz",
      sleep_end_at: "timestamptz",
      sleep_source: "text",
      hrv_source: "text",
      hrv_method: "text",
      workout_count: "integer",
    };
    const def = cols.map((c) => c + " " + (types[c] ?? "float8")).join(", ");
    const upd = cols.slice(1).map((c) => c + " = excluded." + c).join(", ");
    await tx.unsafe(
      "insert into daily_summary (" + cols.join(", ") + ") select " + cols.join(", ") +
        " from jsonb_to_recordset($1::jsonb) as x(" + def + ")" +
        " on conflict (local_date) do update set " + upd + ", updated_at = now()",
      [tx.json(JSON.parse(JSON.stringify(rows))) as never],
    );
  }
}

async function recomputeRecovery(tx: HealthTx, from: string, to: string): Promise<void> {
  const rows = await tx`
    select local_date::text as d, hrv_sdnn_ms, resting_hr, hrv_source, hrv_method
    from daily_summary
    where local_date >= ${addDays(from, -RECOVERY.BASELINE_DAYS)}::date and local_date <= ${to}::date`;
  const byDay = new Map<string, RecoveryInput>();
  for (const r of rows) {
    byDay.set(String(r.d), {
      day: String(r.d),
      hrv: r.hrv_sdnn_ms as number | null,
      rhr: r.resting_hr as number | null,
      source: r.hrv_source ? String(r.hrv_source) + "|" + String(r.hrv_method ?? "") : null,
    });
  }
  const updates = [...byDay.keys()]
    .filter((d) => d >= from)
    .map((d) => {
      const r = computeRecovery(d, byDay);
      return {
        d,
        score: r.score,
        n: r.baselineDays,
        hb: r.hrvBaseline,
        rb: r.rhrBaseline,
        v: r.score == null ? null : RECOVERY.SCORE_VERSION,
      };
    });
  if (!updates.length) return;
  await tx`
    update daily_summary s set recovery_score = u.score, recovery_baseline_days = u.n,
      hrv_baseline_30d = u.hb, resting_hr_baseline_30d = u.rb, score_version = u.v
    from jsonb_to_recordset(${tx.json(updates)}) as u(d date, score float8, n integer, hb float8, rb float8, v text)
    where s.local_date = u.d`;
}

/** Recompute the affected days and the following baseline window's scores. */
export async function recomputeDailySummary(tx: HealthTx, days: Iterable<string>): Promise<void> {
  const list = [...new Set(days)];
  if (!list.length) return;
  for (const [from, to] of dayRanges(list, 3)) await recomputeRange(tx, from, to);
  for (const [from, to] of dayRanges(list, RECOVERY.BASELINE_DAYS)) {
    await recomputeRecovery(tx, from, addDays(to, RECOVERY.BASELINE_DAYS));
  }
}
