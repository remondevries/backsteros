/** Remon's day is the Europe/Amsterdam calendar day, DST included. */
export const HEALTH_TIME_ZONE = "Europe/Amsterdam";

const formatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: HEALTH_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function parts(date: Date): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of formatter.formatToParts(date)) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return out;
}

/** Amsterdam UTC offset in minutes at the given instant (60 or 120). */
export function amsterdamOffsetMinutes(date: Date): number {
  const p = parts(date);
  const asUtc = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

/** YYYY-MM-DD of the Amsterdam day containing this instant. */
export function localDate(date: Date): string {
  const p = parts(date);
  return (
    String(p.year).padStart(4, "0") +
    "-" +
    String(p.month).padStart(2, "0") +
    "-" +
    String(p.day).padStart(2, "0")
  );
}

export function addDays(day: string, n: number): string {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}

/** UTC instant of Amsterdam midnight starting this day. */
export function dayStart(day: string): Date {
  const guess = Date.parse(day + "T00:00:00Z");
  const first = new Date(guess - amsterdamOffsetMinutes(new Date(guess)) * 60000);
  return new Date(guess - amsterdamOffsetMinutes(first) * 60000);
}

export function isValidDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const d = new Date(day + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}
