/** Inclusive visitor windows for Plausible and Google Analytics stats. */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RANGE_DAYS = new Set([7, 28, 90]);
export const MAX_STATS_DAYS = 366;

export type StatsWindow = {
  from: string;
  to: string;
  rangeDays: number;
};

function utcDay(value: string): Date | null {
  if (!ISO_DATE.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    return null;
  }
  return date;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

export function inclusiveDayCount(from: string, to: string): number {
  const start = utcDay(from);
  const end = utcDay(to);
  if (!start || !end) return 0;
  return Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1;
}

export function previousStatsWindow(from: string, to: string): [string, string] {
  const days = inclusiveDayCount(from, to);
  const previousEnd = addUtcDays(utcDay(from)!, -1);
  const previousStart = addUtcDays(previousEnd, -(days - 1));
  return [isoDate(previousStart), isoDate(previousEnd)];
}

/** Fixed ranges still end yesterday UTC, matching the earlier overview charts. */
export function rangeEndingYesterday(
  days: 7 | 28 | 90,
  today = new Date(),
): StatsWindow {
  const end = addUtcDays(
    new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())),
    -1,
  );
  const start = addUtcDays(end, -(days - 1));
  return { from: isoDate(start), to: isoDate(end), rangeDays: days };
}

export function parseStatsWindow(
  query: { range?: string | null; from?: string | null; to?: string | null },
  today = new Date(),
): { ok: true; window: StatsWindow } | { ok: false; error: string } {
  const from = query.from?.trim() ?? "";
  const to = query.to?.trim() ?? "";
  if (from || to) {
    if (!utcDay(from) || !utcDay(to)) {
      return { ok: false, error: "from and to must be dates like 2026-12-01" };
    }
    if (from > to) {
      return { ok: false, error: "from must be on or before to" };
    }
    const rangeDays = inclusiveDayCount(from, to);
    if (rangeDays > MAX_STATS_DAYS) {
      return { ok: false, error: "Choose a range of 366 days or fewer" };
    }
    const latest = isoDate(
      addUtcDays(
        new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())),
        1,
      ),
    );
    if (to > latest) {
      return { ok: false, error: "to cannot be in the future" };
    }
    return { ok: true, window: { from, to, rangeDays } };
  }

  const rangeRaw = query.range == null || query.range === "" ? 28 : Number(query.range);
  if (!RANGE_DAYS.has(rangeRaw)) {
    return { ok: false, error: "range must be 7, 28, or 90" };
  }
  return { ok: true, window: rangeEndingYesterday(rangeRaw as 7 | 28 | 90, today) };
}
