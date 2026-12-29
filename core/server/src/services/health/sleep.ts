import { createHash } from "node:crypto";

import type { HealthTx } from "./db.js";
import { addDays, dayStart, localDate } from "./time.js";
import { HK, sourceKey } from "./types.js";

/** Gap that splits sleep analysis samples into separate sessions. */
export const SLEEP_GAP_MINUTES = 60;

type SleepSample = {
  hk_uuid: string;
  category_value: number | null;
  value: number | null;
  start_at: Date;
  end_at: Date;
  utc_offset_minutes: number;
  source_name: string | null;
  source_bundle_id: string | null;
};

function stableUuid(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return [h.slice(0, 8), h.slice(8, 12), "5" + h.slice(13, 16), "8" + h.slice(17, 20), h.slice(20, 32)].join("-");
}

/** Union length in seconds of intervals. */
function unionSeconds(items: SleepSample[]): number {
  const sorted = [...items].sort((a, b) => a.start_at.getTime() - b.start_at.getTime());
  let total = 0;
  let curS = 0;
  let curE = -Infinity;
  for (const s of sorted) {
    const a = s.start_at.getTime();
    const b = s.end_at.getTime();
    if (a > curE) {
      if (curE > -Infinity) total += curE - curS;
      curS = a;
      curE = b;
    } else if (b > curE) curE = b;
  }
  if (curE > -Infinity) total += curE - curS;
  return total / 1000;
}

export function groupSleepSamples(samples: SleepSample[]) {
  const bySource = new Map<string, SleepSample[]>();
  for (const s of samples) {
    const k = sourceKey(s);
    const list = bySource.get(k) ?? [];
    list.push(s);
    bySource.set(k, list);
  }
  const sessions: Array<Record<string, unknown> & { start_at: Date; end_at: Date; sleep_date: string }> = [];
  for (const [key, list] of bySource) {
    list.sort((a, b) => a.start_at.getTime() - b.start_at.getTime());
    let group: SleepSample[] = [];
    let groupEnd = 0;
    const flush = () => {
      if (group.length === 0) return;
      const stage = (s: SleepSample) => s.category_value ?? (s.value == null ? 1 : Math.round(s.value));
      const pick = (...v: number[]) => group.filter((s) => v.includes(stage(s)));
      const start = group[0]!.start_at;
      const end = new Date(groupEnd);
      const inBed = pick(0);
      const last = group[group.length - 1]!;
      sessions.push({
        id: stableUuid("sleep:" + key + ":" + group[0]!.hk_uuid),
        start_at: start,
        end_at: end,
        utc_offset_minutes: last.utc_offset_minutes,
        sleep_date: localDate(end),
        in_bed_s: inBed.length ? unionSeconds(inBed) : (end.getTime() - start.getTime()) / 1000,
        asleep_s: unionSeconds(pick(1, 3, 4, 5)),
        awake_s: unionSeconds(pick(2)),
        unspecified_s: unionSeconds(pick(1)),
        core_s: unionSeconds(pick(3)),
        deep_s: unionSeconds(pick(4)),
        rem_s: unionSeconds(pick(5)),
        source_name: group[0]!.source_name,
        source_bundle_id: group[0]!.source_bundle_id,
        sample_uuids: group.map((s) => s.hk_uuid),
      });
      group = [];
    };
    for (const s of list) {
      if (group.length && s.start_at.getTime() - groupEnd > SLEEP_GAP_MINUTES * 60000) flush();
      if (!group.length) groupEnd = s.end_at.getTime();
      group.push(s);
      groupEnd = Math.max(groupEnd, s.end_at.getTime());
    }
    flush();
  }
  return sessions;
}

/**
 * Rebuild derived sleep sessions around the given days. Returns the sleep
 * dates that changed.
 */
export async function rebuildDerivedSleep(tx: HealthTx, from: string, to: string): Promise<Set<string>> {
  const windowStart = dayStart(addDays(from, -2));
  const windowEnd = dayStart(addDays(to, 3));
  const rows = (await tx`
    select hk_uuid, category_value, value, start_at, end_at, utc_offset_minutes, source_name, source_bundle_id
    from samples
    where type = ${HK.sleep} and start_at >= ${windowStart} and start_at < ${windowEnd} and deleted_at is null
    order by start_at`) as unknown as SleepSample[];
  const lo = addDays(from, -1);
  const hi = addDays(to, 1);
  const changed = new Set<string>();
  const removed = await tx`
    delete from sleep_sessions
    where origin = 'derived' and sleep_date >= ${lo}::date and sleep_date <= ${hi}::date
    returning sleep_date::text as d`;
  for (const r of removed) changed.add(String(r.d));
  const sessions = groupSleepSamples(rows).filter((s) => s.sleep_date >= lo && s.sleep_date <= hi);
  if (sessions.length) {
    await tx`
      insert into sleep_sessions (id, origin, start_at, end_at, utc_offset_minutes, sleep_date,
        in_bed_s, asleep_s, awake_s, core_s, deep_s, rem_s, unspecified_s, source_name, source_bundle_id, sample_uuids)
      select id, 'derived', start_at, end_at, utc_offset_minutes, sleep_date,
        in_bed_s, asleep_s, awake_s, core_s, deep_s, rem_s, unspecified_s, source_name, source_bundle_id, sample_uuids
      from jsonb_to_recordset(${tx.json(JSON.parse(JSON.stringify(sessions)))}) as x(
        id uuid, start_at timestamptz, end_at timestamptz, utc_offset_minutes smallint, sleep_date date,
        in_bed_s float8, asleep_s float8, awake_s float8, core_s float8, deep_s float8, rem_s float8,
        unspecified_s float8, source_name text, source_bundle_id text, sample_uuids uuid[])
      on conflict (id) do update set start_at = excluded.start_at, end_at = excluded.end_at,
        sleep_date = excluded.sleep_date, in_bed_s = excluded.in_bed_s, asleep_s = excluded.asleep_s,
        awake_s = excluded.awake_s, core_s = excluded.core_s, deep_s = excluded.deep_s, rem_s = excluded.rem_s,
        unspecified_s = excluded.unspecified_s, sample_uuids = excluded.sample_uuids`;
    for (const s of sessions) changed.add(s.sleep_date);
  }
  return changed;
}
