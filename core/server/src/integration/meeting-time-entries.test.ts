import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, type TestContext } from "node:test";

import { and, eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import {
  externalCalendarEvents,
  meetings,
  projects,
  timeEntries,
  users,
  workspaceIntegrationSecrets,
  workspaces,
} from "../db/schema.js";
import { updateGoogleCalendarSettings } from "../services/google-calendar-settings.js";
import { syncMeetingTimeEntries } from "../services/meeting-time-entries.js";
import * as taskLabelService from "../services/task-labels.js";
import * as projectService from "../services/tasks-projects.js";
import * as timeEntryService from "../services/time-entries/index.js";
import { pushPendingTimeEntries } from "../services/time-sync.js";

after(async () => {
  await sqlClient.end();
});

const HOUR = 3_600_000;
const startedAt = Math.floor(Date.now() / 1000) * 1000;
const ago = (hours: number) => new Date(startedAt - hours * HOUR);

async function seed(context: TestContext) {
  const userId = `user-${randomUUID()}`;
  const workspaceId = `ws-${randomUUID()}`;
  const projectId = `project-${randomUUID()}`;
  const otherProjectId = `project-${randomUUID()}`;
  context.after(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });
  await db.insert(users).values({ id: userId, clerkId: `clerk-${userId}`, email: `${userId}@test.com` });
  await db.insert(workspaces).values({ id: workspaceId, name: "Events", slug: `s-${randomUUID()}`, ownerUserId: userId });
  await db.insert(projects).values([
    { id: projectId, workspaceId, key: "QM", name: "Linked" },
    { id: otherProjectId, workspaceId, key: "HE", name: "Other" },
  ]);
  const addEvent = async (
    startAt: Date,
    endAt: Date,
    { event = {}, meeting = {} }: {
      event?: Partial<typeof externalCalendarEvents.$inferInsert>;
      meeting?: Partial<typeof meetings.$inferInsert>;
    } = {},
  ) => {
    const eventId = `event-${randomUUID()}`;
    const meetingId = `meeting-${randomUUID()}`;
    await db.insert(externalCalendarEvents).values({
      id: eventId,
      workspaceId,
      provider: "google_calendar",
      calendarId: "primary",
      externalId: eventId,
      title: "Daily Briefing",
      status: "confirmed",
      startAt,
      endAt,
      ...event,
    });
    await db.insert(meetings).values({
      id: meetingId,
      workspaceId,
      title: "Daily Briefing",
      projectId,
      externalCalendarEventId: eventId,
      startAt,
      endAt,
      sortOrder: 1,
      ...meeting,
    });
    return {
      meetingId,
      setEvent: (set: Partial<typeof externalCalendarEvents.$inferInsert>) =>
        db.update(externalCalendarEvents).set(set).where(eq(externalCalendarEvents.id, eventId)),
      setMeeting: (set: Partial<typeof meetings.$inferInsert>) =>
        db.update(meetings).set(set).where(eq(meetings.id, meetingId)),
      entries: () =>
        db
          .select()
          .from(timeEntries)
          .where(and(eq(timeEntries.entityType, "meeting"), eq(timeEntries.entityId, meetingId))),
      tracked: async () =>
        (await db.select().from(meetings).where(eq(meetings.id, meetingId)))[0]
          ?.trackedDurationSeconds,
    };
  };
  const sync = () => syncMeetingTimeEntries(workspaceId);
  return { workspaceId, projectId, otherProjectId, addEvent, sync };
}

test("an event on a project gets one entry once it is over, and it follows the event", async (context) => {
  const { otherProjectId, addEvent, sync } = await seed(context);
  const event = await addEvent(ago(1), ago(-1));
  assert.deepEqual(await sync(), { changed: 0, failed: 0 });

  await event.setEvent({ endAt: ago(0.25) });
  assert.deepEqual(await sync(), { changed: 1, failed: 0 });
  assert.deepEqual(await sync(), { changed: 0, failed: 0 });
  const [entry] = await event.entries();
  assert.ok(entry);
  assert.equal(entry.durationSeconds, 2700);
  assert.equal(entry.source, "manual");
  assert.equal(await event.tracked(), 2700);

  await event.setEvent({ startAt: ago(2) });
  await event.setMeeting({ projectId: otherProjectId });
  await sync();
  const [moved, ...more] = await event.entries();
  assert.equal(more.length, 0);
  assert.equal(moved?.id, entry.id);
  assert.equal(moved?.durationSeconds, 6300);
  assert.equal(moved?.projectId, otherProjectId);

  // Without a project it does not count; putting one back restores it.
  await event.setMeeting({ projectId: null });
  await sync();
  assert.ok((await event.entries())[0]?.deletedAt);
  assert.equal(await event.tracked(), null);
  await event.setMeeting({ projectId: otherProjectId });
  await sync();
  const restored = await event.entries();
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.deletedAt, null);

  await event.setMeeting({ deletedAt: new Date() });
  await sync();
  assert.ok((await event.entries())[0]?.deletedAt);
});

test("a hand-made change stays until the event changes", async (context) => {
  const { workspaceId, otherProjectId, addEvent, sync } = await seed(context);
  const event = await addEvent(ago(3), ago(2));
  await sync();
  const [entry] = await event.entries();
  assert.ok(entry);
  await timeEntryService.updateTimeEntry(workspaceId, entry.id, { durationSeconds: 1800 });
  await event.setMeeting({ notes: "Long talk", projectId: otherProjectId });
  await sync();
  assert.equal((await event.entries())[0]?.durationSeconds, 1800);
  assert.equal((await event.entries())[0]?.projectId, otherProjectId);
  await event.setEvent({ startAt: ago(4) });
  await sync();
  assert.equal((await event.entries())[0]?.durationSeconds, 7200);

  await timeEntryService.deleteTimeEntry(workspaceId, entry.id);
  await sync();
  await event.setEvent({ startAt: ago(5) });
  assert.deepEqual(await sync(), { changed: 0, failed: 0 });
  assert.ok((await event.entries())[0]?.deletedAt);
});

test("events that should not count are skipped, and copies count once", async (context) => {
  const { workspaceId, addEvent, sync } = await seed(context);
  const start = ago(3);
  const end = ago(2);
  const skipped = [
    await addEvent(start, end, { event: { deletedAt: new Date() } }),
    await addEvent(start, end, { event: { allDay: true } }),
    await addEvent(start, end, { event: { status: "cancelled" } }),
    await addEvent(start, end, { meeting: { projectId: null } }),
    await addEvent(start, end, {
      event: { raw: { attendees: [{ self: true, responseStatus: "declined" }] } },
    }),
  ];
  const timed = await addEvent(start, end);
  await timeEntryService.createTimeEntry(workspaceId, {
    entityType: "meeting",
    entityId: timed.meetingId,
    startedAt: start.toISOString(),
    endedAt: end.toISOString(),
  });
  const copies = [
    await addEvent(start, end, { event: { icalUid: "same" } }),
    await addEvent(start, end, { event: { icalUid: "same", calendarId: "work" } }),
  ];
  assert.deepEqual(await sync(), { changed: 1, failed: 0 });
  for (const event of skipped) assert.equal((await event.entries()).length, 0);
  assert.equal((await timed.entries()).length, 1);
  const counted = await Promise.all(copies.map(async (copy) => (await copy.entries()).length));
  assert.deepEqual(counted.sort(), [0, 1]);
});

test("events use the label from settings unless they have their own", async (context) => {
  const { workspaceId, projectId, addEvent, sync } = await seed(context);
  await db.insert(workspaceIntegrationSecrets).values({
    workspaceId,
    binarycocoaBaseUrl: "https://time.example.com",
    binarycocoaApiToken: "token",
  });
  const addLabel = async (name: string, timeSyncActivityId: string) => {
    const label = await taskLabelService.createTaskLabel(workspaceId, { name });
    await taskLabelService.updateTaskLabel(workspaceId, label!.id, { timeSyncActivityId });
    return label!.id;
  };
  const work = await addLabel("Work", "5");
  const design = await addLabel("Design", "12");
  await projectService.updateProject(workspaceId, projectId, {
    timeSyncProvider: "binarycocoa",
    timeSyncProjectId: "2",
  });
  await db.update(projects).set({ labelIds: [work] }).where(eq(projects.id, projectId));
  const activities: number[] = [];
  const countAndSend = async (labelIds: string[], hours: number, calendarId?: string) => {
    await addEvent(ago(hours), ago(hours - 1), {
      meeting: { labelIds },
      event: calendarId ? { calendarId } : {},
    });
    await sync();
    await pushPendingTimeEntries(workspaceId, (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/users/me")) {
        return Response.json({ id: 1, username: "me", timezone: "UTC" });
      }
      activities.push(JSON.parse(String(init?.body)).activity);
      return Response.json({ id: activities.length });
    }) as typeof fetch);
  };

  await countAndSend([], 2);
  const meetingsLabel = await addLabel("Meetings", "4");
  const saved = await updateGoogleCalendarSettings(workspaceId, { eventLabelId: meetingsLabel });
  assert.equal(saved.eventLabelId, meetingsLabel);
  await countAndSend([], 4);
  await countAndSend([design], 6);
  assert.deepEqual(activities, [5, 4, 12]);

  const other = { dockOrder: [], dockHidden: ["work"] };
  const own = { dockNames: { work: "Office" }, dockLabels: { work: design } };
  const named = await updateGoogleCalendarSettings(workspaceId, {
    agendaPrefs: { ...other, ...own },
  });
  assert.equal(named.eventLabelId, meetingsLabel);
  // The agenda saves without names and labels; they stay until they are sent.
  const kept = await updateGoogleCalendarSettings(workspaceId, { agendaPrefs: other });
  assert.deepEqual(kept.agendaPrefs, { ...other, ...own });

  // The label of the event's calendar goes before the general one.
  await countAndSend([], 10, "work");
  await countAndSend([], 12);
  assert.deepEqual(activities.splice(3), [12, 4]);
  const { rows } = await timeEntryService.listTimeEntries(workspaceId, {});
  const calendarIds = await timeEntryService.meetingCalendarIds(
    workspaceId,
    rows.map((row) => row.entityId),
  );
  assert.equal([...calendarIds.values()].filter((calendarId) => calendarId === "work").length, 1);

  const reset = await updateGoogleCalendarSettings(workspaceId, {
    agendaPrefs: { ...other, dockNames: {}, dockLabels: {} },
  });
  assert.deepEqual(reset.agendaPrefs, other);

  await assert.rejects(updateGoogleCalendarSettings(workspaceId, { eventLabelId: "unknown" }));
  const cleared = await updateGoogleCalendarSettings(workspaceId, { eventLabelId: null });
  assert.equal(cleared.eventLabelId, null);
  await countAndSend([], 8);
  assert.deepEqual(activities, [5, 4, 12, 5]);
});

test("the outside entry follows by its id, and older events are never sent", async (context) => {
  const { workspaceId, projectId, otherProjectId, addEvent, sync } = await seed(context);
  await db.insert(workspaceIntegrationSecrets).values({
    workspaceId,
    binarycocoaBaseUrl: "https://time.example.com",
    binarycocoaApiToken: "token",
  });
  const label = await taskLabelService.createTaskLabel(workspaceId, { name: "Meetings" });
  await taskLabelService.updateTaskLabel(workspaceId, label!.id, { timeSyncActivityId: "4" });
  await projectService.updateProject(workspaceId, projectId, {
    timeSyncProvider: "binarycocoa",
    timeSyncProjectId: "2",
  });
  const sheets = new Map<number, { begin: string; end: string }>();
  const calls: string[] = [];
  const push = () =>
    pushPendingTimeEntries(workspaceId, (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace("/api", "");
      const method = init?.method ?? "GET";
      if (path === "/users/me") return Response.json({ id: 1, username: "me", timezone: "UTC" });
      calls.push(`${method} ${path}`);
      const sheetId = path === "/timesheets" ? 77 : Number(path.split("/")[2]);
      if (method === "DELETE") {
        sheets.delete(sheetId);
        return new Response(null, { status: 204 });
      }
      sheets.set(sheetId, JSON.parse(String(init?.body)));
      return Response.json({ id: sheetId });
    }) as typeof fetch);

  const old = await addEvent(new Date("2026-12-10T16:00:00Z"), new Date("2026-12-10T17:00:00Z"), {
    meeting: { labelIds: [label!.id] },
  });
  const event = await addEvent(ago(3), ago(2), { meeting: { labelIds: [label!.id] } });
  await sync();
  assert.equal((await old.entries())[0]?.source, "import");
  assert.deepEqual(await push(), { sent: 1, failed: 0 });
  assert.deepEqual(calls, ["POST /timesheets"]);

  const endAt = ago(1.5);
  await event.setEvent({ endAt });
  await sync();
  await push();
  assert.equal(calls.at(-1), "PATCH /timesheets/77");
  assert.equal(sheets.get(77)?.end, endAt.toISOString().slice(0, 19));

  // To a project that is not linked: the hours leave the outside tracker.
  await event.setMeeting({ projectId: otherProjectId });
  await sync();
  await push();
  assert.equal(calls.at(-1), "DELETE /timesheets/77");
  assert.deepEqual(await push(), { sent: 0, failed: 0 });
  await event.setMeeting({ projectId });
  await sync();
  await push();
  assert.equal(calls.at(-1), "POST /timesheets");

  // Turning time sync off leaves what was sent.
  const before = calls.length;
  await projectService.updateProject(workspaceId, projectId, { timeSyncProvider: null });
  assert.deepEqual(await push(), { sent: 0, failed: 0 });
  assert.equal(calls.length, before);
});
