/**
 * Date and RRULE arithmetic for edits that reach more than one occurrence of a
 * repeating Google Calendar event. Pure: nothing here talks to Google or the DB.
 *
 * Times are compared as wall-clock time in the series' time zone, so moving an
 * occurrence across a daylight-saving change keeps the hour people see.
 */
import type {
  GoogleCalendarEvent,
  GoogleCalendarEventDate,
} from "./google-calendar-client.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

export function recurrenceLines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((line): line is string => typeof line === "string")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Wall-clock time in `timeZone`, as if it were UTC. */
function wallMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(instant);
  const part = (type: string) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
}

/** Wall-clock position of a Google start/end (all-day: midnight). */
export function eventWallMs(
  value: GoogleCalendarEventDate | undefined,
  timeZone: string,
): number | null {
  if (value?.date) {
    const ms = Date.parse(`${value.date}T00:00:00.000Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  if (!value?.dateTime) return null;
  const instant = new Date(value.dateTime);
  return Number.isNaN(instant.getTime()) ? null : wallMs(instant, timeZone);
}

function fromWallMs(
  ms: number,
  allDay: boolean,
  timeZone: string,
): GoogleCalendarEventDate {
  const iso = new Date(ms).toISOString();
  return allDay
    ? { date: iso.slice(0, 10) }
    : { dateTime: iso.slice(0, 19), timeZone };
}

/** The start the recurrence rule gave an occurrence, before any manual move. */
export function originalStart(
  event: GoogleCalendarEvent,
): GoogleCalendarEventDate | undefined {
  return event.originalStartTime ?? event.start;
}

/**
 * New start/end for a series, from a new start/end for one of its occurrences:
 * the series moves as far as the occurrence did and gets its new duration.
 */
export function moveSeries(input: {
  series: { start?: GoogleCalendarEventDate };
  from: GoogleCalendarEventDate;
  to: { start: GoogleCalendarEventDate; end: GoogleCalendarEventDate };
  timeZone: string;
}): {
  start: GoogleCalendarEventDate;
  end: GoogleCalendarEventDate;
  deltaMs: number;
} {
  const { timeZone } = input;
  const series = eventWallMs(input.series.start, timeZone);
  const from = eventWallMs(input.from, timeZone);
  const start = eventWallMs(input.to.start, timeZone);
  const end = eventWallMs(input.to.end, timeZone);
  if (series == null || from == null || start == null || end == null) {
    throw new Error("Could not work out the new time of this repeating event");
  }
  const allDay = Boolean(input.to.start.date);
  const deltaMs = start - from;
  return {
    start: fromWallMs(series + deltaMs, allDay, timeZone),
    end: fromWallMs(series + deltaMs + (end - start), allDay, timeZone),
    deltaMs,
  };
}

function shiftUntil(value: string, deltaMs: number): string {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(value);
  if (!match) return value;
  const [, y, m, d, hh, mm, ss] = match;
  const at = Date.UTC(+y!, +m! - 1, +d!, +(hh ?? 0), +(mm ?? 0), +(ss ?? 0));
  const shift = hh ? deltaMs : Math.round(deltaMs / DAY_MS) * DAY_MS;
  const compact = new Date(at + shift).toISOString().replace(/[-:]/g, "");
  return hh ? `${compact.slice(0, 15)}Z` : compact.slice(0, 8);
}

/**
 * Keep a rule in step with a series that moved. A weekly rule names its
 * weekday, so moving Monday to Tuesday has to change the rule as well.
 */
export function shiftRecurrence(
  lines: readonly string[],
  move: { from: GoogleCalendarEventDate; to: GoogleCalendarEventDate; timeZone: string },
): string[] {
  const from = eventWallMs(move.from, move.timeZone);
  const to = eventWallMs(move.to, move.timeZone);
  if (from == null || to == null || from === to) return [...lines];
  const days = Math.floor(to / DAY_MS) - Math.floor(from / DAY_MS);

  return lines.map((line) => {
    if (!/^RRULE:/i.test(line)) return line;
    const parts = line.slice(6).split(";").map((part) => part.trim()).filter(Boolean);
    const valueOf = (key: string) =>
      parts
        .find((part) => part.toUpperCase().startsWith(`${key}=`))
        ?.slice(key.length + 1)
        .toUpperCase();
    const named = ["BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "BYYEARDAY", "BYWEEKNO"].filter(
      (key) => valueOf(key) != null,
    );
    const weekday = WEEKDAYS.indexOf(valueOf("BYDAY") ?? "");
    const oneWeekday =
      valueOf("FREQ") === "WEEKLY" && named.length === 1 && weekday >= 0;
    if (days !== 0 && named.length > 0 && !oneWeekday) {
      throw new Error(
        "This event repeats on fixed days. Change its repeat setting to move it to another day.",
      );
    }
    return `RRULE:${parts
      .map((part) => {
        const key = part.split("=")[0]!.toUpperCase();
        if (key === "BYDAY" && oneWeekday) {
          return `BYDAY=${WEEKDAYS[(((weekday + days) % 7) + 7) % 7]}`;
        }
        if (key === "UNTIL") return `UNTIL=${shiftUntil(part.slice(6), to - from)}`;
        return part;
      })
      .join(";")}`;
  });
}

/** `COUNT` covers the whole series: a split leaves the rest for the new one. */
export function recurrenceAfter(
  lines: readonly string[],
  earlierOccurrences: number,
): string[] {
  return lines.map((line) =>
    /^RRULE:/i.test(line)
      ? line.replace(
          /;COUNT=(\d+)/i,
          (_, count: string) =>
            `;COUNT=${Math.max(1, Number(count) - earlierOccurrences)}`,
        )
      : line,
  );
}

/**
 * Google gives the occurrences of a moved or split series new ids. Pair each
 * old one with the new one at the matching time, so notes and hours can follow.
 */
export function matchOccurrences(
  before: readonly { id: string; event: GoogleCalendarEvent }[],
  after: readonly { id: string; event: GoogleCalendarEvent }[],
  move: { deltaMs: number; timeZone: string },
): Map<string, string> {
  const open = after
    .map(({ id, event }) => ({
      id,
      at: eventWallMs(originalStart(event), move.timeZone),
    }))
    .filter((entry): entry is { id: string; at: number } => entry.at != null);
  const pairs: { from: string; to: string; gap: number }[] = [];
  for (const { id, event } of before) {
    const at = eventWallMs(originalStart(event), move.timeZone);
    if (at == null) continue;
    for (const candidate of open) {
      const gap = Math.abs(candidate.at - (at + move.deltaMs));
      if (gap <= 3 * HOUR_MS) pairs.push({ from: id, to: candidate.id, gap });
    }
  }
  const matched = new Map<string, string>();
  const taken = new Set<string>();
  for (const pair of pairs.sort((left, right) => left.gap - right.gap)) {
    if (matched.has(pair.from) || taken.has(pair.to)) continue;
    matched.set(pair.from, pair.to);
    taken.add(pair.to);
  }
  return matched;
}
