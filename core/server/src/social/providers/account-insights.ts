/** Daily account insights (views, reach, new followers) shared by Meta and Threads. */

const DAY = 24 * 60 * 60 * 1000;

/** Value per UTC day (`YYYY-MM-DD`). */
export type DailySeries = ReadonlyMap<string, number>;

export type AccountInsights = {
  /** Account-wide views per day ("Views"). */
  views?: DailySeries | null;
  /** Unique accounts reached per day, or profile views on Threads. */
  reach?: DailySeries | null;
  reachLabel?: string;
  /** New followers per day. */
  followerGains?: DailySeries | null;
};

type InsightValue = { value?: number | Record<string, number>; end_time?: string };
export type InsightsBody = {
  data?: Array<{ name?: string; period?: string; values?: InsightValue[] }>;
};

/**
 * Daily values from a Graph insights body. `end_time` marks the end of the
 * day the value covers, so the day is the one before it.
 */
export function dailySeriesFrom(body: InsightsBody | null | undefined, metric: string): DailySeries | null {
  const entry = body?.data?.find(item => item.name === metric);
  if (!entry?.values?.length) return null;
  const series = new Map<string, number>();
  for (const point of entry.values) {
    if (!point.end_time || typeof point.value !== "number") continue;
    const end = Date.parse(point.end_time);
    if (Number.isNaN(end)) continue;
    const key = new Date(end - DAY).toISOString().slice(0, 10);
    series.set(key, (series.get(key) ?? 0) + point.value);
  }
  return series.size ? series : null;
}

/** Unix-second windows of at most 30 days covering `days` back from now, twice (this period and the one before). */
export function insightWindows(days: number, now: Date): Array<{ since: number; until: number }> {
  const end = Math.floor(now.getTime() / 1000);
  const span = days * 86_400;
  const windows: Array<{ since: number; until: number }> = [];
  for (let start = end - 2 * span; start < end; start += 30 * 86_400) {
    windows.push({ since: start, until: Math.min(start + 30 * 86_400, end) });
  }
  return windows;
}

/** Merge several partial series (one per window); null when all are empty. */
export function mergeSeries(parts: ReadonlyArray<DailySeries | null>): DailySeries | null {
  const out = new Map<string, number>();
  for (const part of parts) for (const [key, value] of part ?? []) out.set(key, value);
  return out.size ? out : null;
}
