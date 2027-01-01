import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, afterEach, beforeEach } from "node:test";

import { and, eq, isNull } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  externalCalendarEvents,
  meetings,
  users,
  workspaceIntegrationSecrets,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";

type Row = Record<string, any>;
const DAY = 24 * 60 * 60 * 1000;
const calendarId = "primary";
const realFetch = globalThis.fetch;
// A Monday two weeks back at 09:00 UTC, so the series has past and future.
const monday = (() => {
  const date = new Date(Date.now() - 14 * DAY);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  date.setUTCHours(9, 0, 0, 0);
  return date;
})();
const week = (count: number, hours = 0) =>
  new Date(monday.getTime() + count * 7 * DAY + hours * 60 * 60 * 1000).toISOString();

/** Small stand-in for Google Calendar: stores masters, expands weekly rules. */
class FakeGoogle {
  events = new Map<string, Row>();
  calls: { method: string; url: URL; body: Row }[] = [];
  failPatch = false;
  private next = 0;

  private instances(master: Row): Row[] {
    const rule: string | undefined = master.recurrence?.[0];
    if (!rule) return [master];
    const until = /UNTIL=(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(rule);
    const untilMs = until
      ? Date.UTC(+until[1]!, +until[2]! - 1, +until[3]!, +until[4]!, +until[5]!, +until[6]!)
      : Date.now() + 200 * DAY;
    const count = Number(/COUNT=(\d+)/.exec(rule)?.[1] ?? 1000);
    const ms = (value: string) => Date.parse(/Z$/.test(value) ? value : `${value}Z`);
    const start = ms(master.start.dateTime);
    const length = ms(master.end.dateTime) - start;
    const out: Row[] = [];
    for (let at = start; at <= untilMs && out.length < count; at += 7 * DAY) {
      const startTime = { dateTime: new Date(at).toISOString(), timeZone: "UTC" };
      const { recurrence: _, ...fields } = master;
      out.push({
        ...fields,
        id: `${master.id}_${at}`,
        recurringEventId: master.id,
        start: startTime,
        originalStartTime: startTime,
        end: { dateTime: new Date(at + length).toISOString(), timeZone: "UTC" },
      });
    }
    return out;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "www.googleapis.com") return realFetch(input, init);
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
    this.calls.push({ method, url, body });
    const reply = (value: unknown, status = 200) =>
      new Response(status === 204 ? null : JSON.stringify(value), { status });
    const path = url.pathname.replace("/calendar/v3", "");
    if (path.endsWith("/calendarList")) {
      return reply({ items: [{ id: calendarId, primary: true, timeZone: "UTC" }] });
    }
    const [, , , , eventId, sub] = path.split("/");
    if (!eventId && method === "POST") {
      const id = `new${(this.next += 1)}`;
      const created = { ...body, id, iCalUID: `${id}@test`, etag: id, status: "confirmed" };
      this.events.set(id, created);
      return reply(created);
    }
    if (!eventId) {
      const min = Date.parse(url.searchParams.get("timeMin")!);
      const max = Date.parse(url.searchParams.get("timeMax")!);
      return reply({
        items: [...this.events.values()]
          .flatMap((event) => this.instances(event))
          .filter((event) => {
            const at = Date.parse(event.start.dateTime ?? event.start.date);
            return at >= min && at <= max;
          }),
      });
    }
    const stored = this.events.get(eventId);
    const instance = [...this.events.values()]
      .flatMap((event) => this.instances(event))
      .find((event) => event.id === eventId);
    const event = stored ?? instance;
    if (!event) return reply({ error: { message: "Not Found" } }, 404);
    if (sub === "instances") {
      const before = Date.parse(url.searchParams.get("timeMax")!);
      return reply({
        items: this.instances(event).filter((row) => Date.parse(row.start.dateTime) < before),
      });
    }
    if (method === "DELETE") {
      this.events.delete(eventId);
      return reply(null, 204);
    }
    if (method === "PATCH") {
      if (this.failPatch) return reply({ error: { message: "Backend Error" } }, 500);
      const next = { ...event, ...body, etag: randomUUID() };
      if (stored) this.events.set(eventId, next);
      return reply(next);
    }
    return reply(event);
  };
}

let google: FakeGoogle;
let app: ReturnType<typeof createApp>;
let ctx: { userId: string; workspaceId: string; secret: string };

beforeEach(async () => {
  google = new FakeGoogle();
  globalThis.fetch = google.fetch as typeof fetch;
  app = createApp();
  const userId = `user-${randomUUID()}`;
  const workspaceId = `workspace-${randomUUID()}`;
  const secret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  ctx = { userId, workspaceId, secret };
  await db.insert(users).values({
    id: userId,
    clerkId: `clerk-${randomUUID()}`,
    email: `${userId}@example.test`,
  });
  await db
    .insert(workspaces)
    .values({ id: workspaceId, name: "Calendar", slug: workspaceId, ownerUserId: userId });
  await db.insert(apiKeys).values({
    id: `key-${randomUUID()}`,
    workspaceId,
    userId,
    name: "calendar",
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });
  await db.insert(workspaceIntegrationSecrets).values({
    workspaceId,
    googleCalendarClientId: "test",
    googleCalendarClientSecret: "test",
    googleCalendarRefreshToken: "test",
    googleCalendarAccessToken: "test",
    googleCalendarAccessTokenExpiresAt: new Date(Date.now() + DAY),
  });
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  const own = ctx.workspaceId;
  await db.delete(meetings).where(eq(meetings.workspaceId, own));
  await db.delete(externalCalendarEvents).where(eq(externalCalendarEvents.workspaceId, own));
  await db
    .delete(workspaceIntegrationSecrets)
    .where(eq(workspaceIntegrationSecrets.workspaceId, own));
  await db.delete(apiKeys).where(eq(apiKeys.workspaceId, own));
  await db.delete(workspaces).where(eq(workspaces.id, own));
  await db.delete(users).where(eq(users.id, ctx.userId));
});

after(async () => {
  await sqlClient.end();
});

async function call(method: string, path: string, body?: Row) {
  const response = await app.request(`/api/v1/external-calendar-events${path}`, {
    method,
    headers: {
      authorization: `Bearer ${ctx.secret}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as Row };
}

async function rows() {
  return db
    .select()
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.workspaceId, ctx.workspaceId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .orderBy(externalCalendarEvents.startAt);
}

async function createWeekly(rule = "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6") {
  const created = await call("POST", "", {
    calendarId,
    title: "Weekly",
    startAt: week(0),
    endAt: week(0, 1),
    recurrence: [rule],
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return rows();
}

/** A meeting (project, notes, hours) on an occurrence. */
async function note(eventId: string, title = "Weekly") {
  const id = `meeting-${randomUUID()}`;
  await db.insert(meetings).values({
    id,
    workspaceId: ctx.workspaceId,
    title,
    externalCalendarEventId: eventId,
    startAt: new Date(),
  });
  return id;
}

async function noteEvent(meetingId: string) {
  const [row] = await db
    .select({ meeting: meetings, event: externalCalendarEvents })
    .from(meetings)
    .innerJoin(
      externalCalendarEvents,
      eq(externalCalendarEvents.id, meetings.externalCalendarEventId),
    )
    .where(eq(meetings.id, meetingId));
  return row!;
}

test("creates a timed and an all-day event without mailing anyone", async () => {
  const timed = await call("POST", "", {
    calendarId,
    title: "Lunch",
    startAt: week(3),
    endAt: week(3, 1),
    location: "Office",
  });
  assert.equal(timed.status, 200, JSON.stringify(timed.body));
  assert.equal(timed.body.title, "Lunch");
  assert.equal(timed.body.startAt, week(3));
  const allDay = await call("POST", "", {
    calendarId,
    title: "Holiday",
    allDay: true,
    startDate: "2027-02-01",
    endDate: "2027-02-01",
  });
  assert.equal(allDay.body.endDate, "2027-02-02");
  assert.ok(google.calls.every(({ url, method }) =>
    method !== "POST" || url.searchParams.get("sendUpdates") === "none"));
  assert.equal((await rows()).length, 2);

  const backwards = await call("POST", "", {
    calendarId,
    title: "Wrong",
    startAt: week(3, 1),
    endAt: week(3),
  });
  assert.equal(backwards.status, 400);
});

test("a repeating event is stored as its occurrences only", async () => {
  const stored = await createWeekly();
  assert.equal(stored.length, 6);
  assert.ok(stored.every((row) => row.externalId.includes("_")));
});

test("answering an invitation changes only the own answer and tells the organizer", async () => {
  google.events.set("invite", {
    id: "invite",
    summary: "Invite",
    status: "confirmed",
    etag: "1",
    organizer: { email: "host@example.test" },
    start: { dateTime: week(3) },
    end: { dateTime: week(3, 1) },
    attendees: [
      { email: "me@example.test", self: true, responseStatus: "needsAction" },
      { email: "other@example.test", responseStatus: "needsAction" },
    ],
  });
  const { syncGoogleCalendar } = await import("../services/google-calendar-settings.js");
  await syncGoogleCalendar(ctx.workspaceId);
  const [event] = await rows();
  // Someone else answered after the sync.
  google.events.get("invite")!.attendees[1].responseStatus = "accepted";

  const answered = await call("PATCH", `/${event!.id}`, { selfResponseStatus: "tentative" });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.selfResponseStatus, "tentative");
  assert.deepEqual(
    answered.body.attendees.map((row: Row) => row.responseStatus),
    ["tentative", "accepted"],
  );
  assert.equal(google.calls.at(-1)!.url.searchParams.get("sendUpdates"), "all");

  const [own] = await createWeekly("RRULE:FREQ=WEEKLY;COUNT=1");
  const refused = await call("PATCH", `/${own!.id}`, { selfResponseStatus: "accepted" });
  assert.equal(refused.status, 400);
});

test("moving the whole series keeps notes on their occurrence", async () => {
  const before = await createWeekly();
  const first = await note(before[1]!.id);
  const second = await note(before[2]!.id);
  const moved = await call("PATCH", `/${before[2]!.id}`, {
    startAt: week(2, 26),
    endAt: week(2, 26.5),
    title: "Moved",
    recurrenceUpdateScope: "series",
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.startAt, week(2, 26));
  assert.equal(moved.body.linkedMeetingId, second);
  const after = await rows();
  assert.equal(after.length, 6);
  after.forEach((row, index) => {
    assert.equal(row.title, "Moved");
    assert.equal(row.startAt!.toISOString(), week(index, 26));
    assert.equal(row.endAt!.toISOString(), week(index, 26.5));
  });
  const kept = await noteEvent(first);
  assert.equal(kept.event.startAt!.toISOString(), week(1, 26));
  assert.equal(kept.meeting.title, "Moved");
  assert.equal(kept.meeting.startAt!.toISOString(), week(1, 26));
  assert.match([...google.events.values()][0]!.recurrence[0], /BYDAY=TU/);
});

test("this and following splits the series, with guests, count and notes", async () => {
  const before = await createWeekly();
  const master = [...google.events.values()][0]!;
  master.organizer = { self: true };
  master.attendees = [{ email: "guest@example.test", responseStatus: "accepted" }];
  const past = await note(before[1]!.id);
  const future = await note(before[4]!.id);
  const changed = await call("PATCH", `/${before[3]!.id}`, {
    startAt: week(3, 2),
    endAt: week(3, 3),
    recurrenceUpdateScope: "following",
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const after = await rows();
  assert.deepEqual(
    after.map((row) => row.startAt!.toISOString()),
    [week(0), week(1), week(2), week(3, 2), week(4, 2), week(5, 2)],
  );
  const created = [...google.events.values()][1]!;
  assert.match(created.recurrence[0], /COUNT=3/);
  assert.equal(created.attendees[0].email, "guest@example.test");
  assert.equal((await noteEvent(past)).event.id, before[1]!.id);
  assert.equal((await noteEvent(future)).event.startAt!.toISOString(), week(4, 2));
});

test("a failed split leaves no second series behind", async () => {
  const before = await createWeekly();
  google.failPatch = true;
  const failed = await call("PATCH", `/${before[3]!.id}`, {
    title: "Split",
    recurrenceUpdateScope: "following",
  });
  assert.equal(failed.status, 400);
  assert.equal(google.events.size, 1);
  assert.equal((await rows()).length, 6);
});

test("an event can start and stop repeating, and keeps its notes", async () => {
  const single = await call("POST", "", {
    calendarId,
    title: "Once",
    startAt: week(1),
    endAt: week(1, 1),
  });
  const meetingId = await note(single.body.id);
  const repeating = await call("PATCH", `/${single.body.id}`, {
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
  });
  assert.equal(repeating.status, 200, JSON.stringify(repeating.body));
  assert.equal(repeating.body.linkedMeetingId, meetingId);
  assert.equal((await rows()).length, 4);

  const stopped = await call("PATCH", `/${repeating.body.id}`, {
    recurrence: null,
    recurrenceUpdateScope: "series",
  });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.equal(stopped.body.linkedMeetingId, meetingId);
  assert.equal((await rows()).length, 1);
});

test("a series edit leaves copies in another calendar to the sync", async () => {
  const before = await createWeekly();
  await db.insert(externalCalendarEvents).values({
    ...before[2]!,
    id: `copy-${randomUUID()}`,
    calendarId: "other",
  });
  await call("PATCH", `/${before[2]!.id}`, {
    startAt: week(2, 1),
    endAt: week(2, 2),
    recurrenceUpdateScope: "series",
  });
  assert.equal((await rows()).filter((row) => row.calendarId === "other").length, 1);
});
