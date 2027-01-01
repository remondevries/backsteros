import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  externalCalendarEvents,
  meetings,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { externalCalendarEventId } from "../lib/google-calendar-client.js";
import { GOOGLE_CALENDAR_PROVIDER } from "../services/google-calendar-settings.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
  await sqlClient.end();
});

async function json(
  app: ReturnType<typeof createApp>,
  path: string,
  token: string,
  init: RequestInit = {},
) {
  const response = await app.request(path, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      authorization: `Bearer ${token}`,
      ...init.headers,
    },
  });
  return {
    status: response.status,
    body: (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null,
  };
}

async function seed() {
  const userId = id("user");
  const workspaceId = id("workspace");
  const secret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const calendarId = "primary";
  const rawGoogleId = "52bebml6dpv6mdg7l5ji8b03c0";
  const hashedId = externalCalendarEventId(
    workspaceId,
    GOOGLE_CALENDAR_PROVIDER,
    calendarId,
    rawGoogleId,
  );
  const otherRawId = "othergcalrawid000000000001";
  const otherHashedId = externalCalendarEventId(
    workspaceId,
    GOOGLE_CALENDAR_PROVIDER,
    calendarId,
    otherRawId,
  );

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `${userId}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "OS-116",
    slug: id("os116"),
    ownerUserId: userId,
  });
  await db.insert(apiKeys).values({
    id: id("key"),
    workspaceId,
    userId,
    name: "os116",
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });
  await db.insert(externalCalendarEvents).values([
    {
      id: hashedId,
      workspaceId,
      provider: GOOGLE_CALENDAR_PROVIDER,
      calendarId,
      externalId: rawGoogleId,
      title: "Neighbours over for drinks",
      startAt: new Date("2026-10-17T18:00:00.000Z"),
      endAt: new Date("2026-10-17T22:00:00.000Z"),
    },
    {
      id: otherHashedId,
      workspaceId,
      provider: GOOGLE_CALENDAR_PROVIDER,
      calendarId,
      externalId: otherRawId,
      title: "Other synced event",
      startAt: new Date("2026-10-18T10:00:00.000Z"),
      endAt: new Date("2026-10-18T11:00:00.000Z"),
    },
  ]);

  return {
    userId,
    workspaceId,
    secret,
    calendarId,
    rawGoogleId,
    hashedId,
    otherRawId,
    otherHashedId,
  };
}

async function cleanup(workspaceId: string, userId: string) {
  await db.delete(meetings).where(eq(meetings.workspaceId, workspaceId));
  await db
    .delete(externalCalendarEvents)
    .where(eq(externalCalendarEvents.workspaceId, workspaceId));
  await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
}

test("OS-116: POST with raw Google id stores hashed external_calendar_events.id", async () => {
  const app = createApp();
  const ctx = await seed();
  try {
    const created = await json(app, "/api/v1/meetings", ctx.secret, {
      method: "POST",
      body: JSON.stringify({
        title: "Neighbours over for drinks",
        notes: "Shopping list",
        status: "ready_to_start",
        startAt: "2026-10-17T18:00:00.000Z",
        endAt: "2026-10-17T22:00:00.000Z",
        format: "in_person",
        location: "Home (Turfmarkt)",
        externalCalendarEventId: ctx.rawGoogleId,
        calendarId: ctx.calendarId,
      }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body?.externalCalendarEventId, ctx.hashedId);

    const [row] = await db
      .select({
        externalCalendarEventId: meetings.externalCalendarEventId,
      })
      .from(meetings)
      .where(eq(meetings.id, String(created.body?.id)))
      .limit(1);
    assert.equal(row?.externalCalendarEventId, ctx.hashedId);
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("OS-116: POST with hashed id stores as-is", async () => {
  const app = createApp();
  const ctx = await seed();
  try {
    const created = await json(app, "/api/v1/meetings", ctx.secret, {
      method: "POST",
      body: JSON.stringify({
        title: "Hashed link",
        externalCalendarEventId: ctx.hashedId,
      }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body?.externalCalendarEventId, ctx.hashedId);
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("OS-116: POST unknown id returns 422 unknown_external_calendar_event", async () => {
  const app = createApp();
  const ctx = await seed();
  try {
    const created = await json(app, "/api/v1/meetings", ctx.secret, {
      method: "POST",
      body: JSON.stringify({
        title: "Missing event",
        externalCalendarEventId: "does-not-exist-on-google-or-local",
      }),
    });
    assert.equal(created.status, 422, JSON.stringify(created.body));
    const err = created.body?.error as { code?: string } | undefined;
    assert.equal(err?.code, "unknown_external_calendar_event");
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("OS-116: POST duplicate link returns 409", async () => {
  const app = createApp();
  const ctx = await seed();
  try {
    const first = await json(app, "/api/v1/meetings", ctx.secret, {
      method: "POST",
      body: JSON.stringify({
        title: "First",
        externalCalendarEventId: ctx.rawGoogleId,
      }),
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));

    const second = await json(app, "/api/v1/meetings", ctx.secret, {
      method: "POST",
      body: JSON.stringify({
        title: "Second",
        externalCalendarEventId: ctx.hashedId,
      }),
    });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    const err = second.body?.error as { code?: string } | undefined;
    assert.equal(err?.code, "EXTERNAL_CALENDAR_EVENT_ALREADY_LINKED");
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("OS-116: PATCH links raw id and null unlinks", async () => {
  const app = createApp();
  const ctx = await seed();
  try {
    const created = await json(app, "/api/v1/meetings", ctx.secret, {
      method: "POST",
      body: JSON.stringify({ title: "Unlinked meeting" }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const meetingId = String(created.body?.id ?? "");
    assert.ok(meetingId);

    const linked = await json(app, `/api/v1/meetings/${meetingId}`, ctx.secret, {
      method: "PATCH",
      body: JSON.stringify({
        externalCalendarEventId: ctx.otherRawId,
        calendarId: ctx.calendarId,
      }),
    });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    assert.equal(linked.body?.externalCalendarEventId, ctx.otherHashedId);
    // Linking seeds schedule/title from the Google event.
    assert.equal(linked.body?.title, "Other synced event");

    const unlinked = await json(
      app,
      `/api/v1/meetings/${meetingId}`,
      ctx.secret,
      {
        method: "PATCH",
        body: JSON.stringify({ externalCalendarEventId: null }),
      },
    );
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.body));
    assert.equal(unlinked.body?.externalCalendarEventId, null);

    const [row] = await db
      .select({
        externalCalendarEventId: meetings.externalCalendarEventId,
      })
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);
    assert.equal(row?.externalCalendarEventId, null);
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("ensure-meeting: creates shell from Google event and is idempotent", async () => {
  const app = createApp();
  const ctx = await seed();
  try {
    const first = await json(
      app,
      `/api/v1/external-calendar-events/${ctx.hashedId}/ensure-meeting`,
      ctx.secret,
      {
        method: "POST",
        body: JSON.stringify({ notes: "Bring snacks" }),
      },
    );
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body?.created, true);
    const meeting = first.body?.meeting as Record<string, unknown> | undefined;
    assert.equal(meeting?.externalCalendarEventId, ctx.hashedId);
    assert.equal(meeting?.title, "Neighbours over for drinks");
    assert.equal(meeting?.notes, "Bring snacks");
    assert.equal(meeting?.startAt, "2026-10-17T18:00:00.000Z");

    const second = await json(
      app,
      `/api/v1/external-calendar-events/${ctx.hashedId}/ensure-meeting`,
      ctx.secret,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body?.created, false);
    const again = second.body?.meeting as Record<string, unknown> | undefined;
    assert.equal(again?.id, meeting?.id);
    assert.equal(again?.notes, "Bring snacks");

    const patched = await json(
      app,
      `/api/v1/meetings/${String(meeting?.id)}`,
      ctx.secret,
      {
        method: "PATCH",
        body: JSON.stringify({
          title: "Client override should be ignored",
          startAt: "2026-10-17T19:00:00.000Z",
          notes: "Updated notes",
        }),
      },
    );
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body?.title, "Neighbours over for drinks");
    assert.equal(patched.body?.startAt, "2026-10-17T18:00:00.000Z");
    assert.equal(patched.body?.notes, "Updated notes");
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("external calendar event exposes icalUid, recurringEventId, and organizer", async () => {
  const app = createApp();
  const ctx = await seed();
  try {
    await db
      .update(externalCalendarEvents)
      .set({
        icalUid: "series-uid@google.com",
        raw: {
          recurringEventId: "series-master-1",
          organizer: {
            email: "remon@lemo-design.com",
            displayName: "Remon Work",
          },
        },
      })
      .where(eq(externalCalendarEvents.id, ctx.hashedId));

    const listed = await json(
      app,
      `/api/v1/external-calendar-events?icalUid=${encodeURIComponent("series-uid@google.com")}`,
      ctx.secret,
    );
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const events = listed.body?.events as
      | Array<Record<string, unknown>>
      | undefined;
    assert.ok(Array.isArray(events));
    assert.equal(events?.length, 1);
    assert.equal(events?.[0]?.icalUid, "series-uid@google.com");
    assert.equal(events?.[0]?.recurringEventId, "series-master-1");
    assert.equal(events?.[0]?.organizerEmail, "remon@lemo-design.com");
    assert.equal(events?.[0]?.organizerDisplayName, "Remon Work");
    assert.equal(events?.[0]?.id, ctx.hashedId);
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("ensure-meeting applyToSeries fans out project/format only", async () => {
  const app = createApp();
  const ctx = await seed();
  const seriesUid = "recurring-series@google.com";
  try {
    await db
      .update(externalCalendarEvents)
      .set({
        icalUid: seriesUid,
        raw: { recurringEventId: "series-master" },
      })
      .where(eq(externalCalendarEvents.id, ctx.hashedId));
    await db
      .update(externalCalendarEvents)
      .set({
        icalUid: seriesUid,
        raw: { recurringEventId: "series-master" },
      })
      .where(eq(externalCalendarEvents.id, ctx.otherHashedId));

    const attendeeIds = ["contact-series-a", "contact-series-b"];
    const primary = await json(
      app,
      `/api/v1/external-calendar-events/${ctx.hashedId}/ensure-meeting`,
      ctx.secret,
      {
        method: "POST",
        body: JSON.stringify({
          format: "video_call",
          projectId: null,
          attendeeContactIds: attendeeIds,
          notes: "Only this occurrence",
          summary: "Primary summary",
          applyToSeries: true,
        }),
      },
    );
    assert.equal(primary.status, 200, JSON.stringify(primary.body));
    assert.equal(primary.body?.created, true);
    const primaryMeeting = primary.body?.meeting as
      | Record<string, unknown>
      | undefined;
    assert.equal(primaryMeeting?.format, "video_call");
    assert.deepEqual(primaryMeeting?.attendeeContactIds, attendeeIds);
    assert.equal(primaryMeeting?.notes, "Only this occurrence");
    assert.equal(primaryMeeting?.summary, "Primary summary");

    const siblingGet = await json(
      app,
      `/api/v1/external-calendar-events/${ctx.otherHashedId}/ensure-meeting`,
      ctx.secret,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    assert.equal(siblingGet.status, 200, JSON.stringify(siblingGet.body));
    const siblingMeeting = siblingGet.body?.meeting as
      | Record<string, unknown>
      | undefined;
    assert.equal(siblingGet.body?.created, false);
    assert.equal(siblingMeeting?.format, "video_call");
    assert.deepEqual(siblingMeeting?.attendeeContactIds, attendeeIds);
    assert.notEqual(siblingMeeting?.notes, "Only this occurrence");
    assert.notEqual(siblingMeeting?.summary, "Primary summary");
    assert.notEqual(siblingMeeting?.id, primaryMeeting?.id);

    // Both occurrences carry the same series id in the meetings list.
    const list = await json(app, `/api/v1/meetings`, ctx.secret, { method: "GET" });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const listed = (list.body?.meetings ?? []) as Array<Record<string, unknown>>;
    const seriesIds = listed
      .filter((row) => row.id === primaryMeeting?.id || row.id === siblingMeeting?.id)
      .map((row) => row.seriesId);
    assert.equal(seriesIds.length, 2);
    assert.equal(seriesIds[0], `${ctx.calendarId}:${seriesUid}`);
    assert.equal(seriesIds[1], seriesIds[0]);
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("ensure-meeting seriesApplyScope following skips past siblings", async () => {
  const app = createApp();
  const ctx = await seed();
  const seriesUid = "recurring-following@google.com";
  const pastRawId = "pastgcalrawid0000000000001";
  const pastHashedId = externalCalendarEventId(
    ctx.workspaceId,
    GOOGLE_CALENDAR_PROVIDER,
    ctx.calendarId,
    pastRawId,
  );
  try {
    await db.insert(externalCalendarEvents).values({
      id: pastHashedId,
      workspaceId: ctx.workspaceId,
      provider: GOOGLE_CALENDAR_PROVIDER,
      calendarId: ctx.calendarId,
      externalId: pastRawId,
      title: "Past occurrence",
      icalUid: seriesUid,
      raw: { recurringEventId: "series-master-following" },
      startAt: new Date("2026-10-10T18:00:00.000Z"),
      endAt: new Date("2026-10-10T19:00:00.000Z"),
    });
    await db
      .update(externalCalendarEvents)
      .set({
        icalUid: seriesUid,
        raw: { recurringEventId: "series-master-following" },
      })
      .where(eq(externalCalendarEvents.id, ctx.hashedId));
    await db
      .update(externalCalendarEvents)
      .set({
        icalUid: seriesUid,
        raw: { recurringEventId: "series-master-following" },
      })
      .where(eq(externalCalendarEvents.id, ctx.otherHashedId));

    const attendeeIds = ["contact-following-a"];
    const primary = await json(
      app,
      `/api/v1/external-calendar-events/${ctx.hashedId}/ensure-meeting`,
      ctx.secret,
      {
        method: "POST",
        body: JSON.stringify({
          attendeeContactIds: attendeeIds,
          seriesApplyScope: "following",
        }),
      },
    );
    assert.equal(primary.status, 200, JSON.stringify(primary.body));
    const primaryMeeting = primary.body?.meeting as
      | Record<string, unknown>
      | undefined;
    assert.deepEqual(primaryMeeting?.attendeeContactIds, attendeeIds);

    const futureGet = await json(
      app,
      `/api/v1/external-calendar-events/${ctx.otherHashedId}/ensure-meeting`,
      ctx.secret,
      { method: "POST", body: JSON.stringify({}) },
    );
    assert.equal(futureGet.status, 200, JSON.stringify(futureGet.body));
    const futureMeeting = futureGet.body?.meeting as
      | Record<string, unknown>
      | undefined;
    assert.equal(futureGet.body?.created, false);
    assert.deepEqual(futureMeeting?.attendeeContactIds, attendeeIds);

    const pastGet = await json(
      app,
      `/api/v1/external-calendar-events/${pastHashedId}/ensure-meeting`,
      ctx.secret,
      { method: "POST", body: JSON.stringify({}) },
    );
    // Past sibling was never ensured by following fan-out → enrichment required.
    assert.notEqual(pastGet.status, 200, JSON.stringify(pastGet.body));
    assert.notEqual(pastGet.body?.created, true);
    const pastMeeting = pastGet.body?.meeting as
      | Record<string, unknown>
      | undefined;
    assert.ok(
      pastMeeting == null ||
        !Array.isArray(pastMeeting.attendeeContactIds) ||
        pastMeeting.attendeeContactIds.length === 0,
      JSON.stringify(pastGet.body),
    );
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});

test("changing an event's time also moves its linked meeting", async () => {
  const app = createApp();
  const ctx = await seed();
  try {
    // Another provider, so the change does not go to Google.
    await db
      .update(externalCalendarEvents)
      .set({ provider: "test_calendar" })
      .where(eq(externalCalendarEvents.id, ctx.hashedId));
    const meetingId = id("meeting");
    await db.insert(meetings).values({
      id: meetingId,
      workspaceId: ctx.workspaceId,
      title: "Neighbours over for drinks",
      externalCalendarEventId: ctx.hashedId,
      startAt: new Date("2026-10-17T18:00:00.000Z"),
      endAt: new Date("2026-10-17T22:00:00.000Z"),
    });

    const changed = await json(
      app,
      `/api/v1/external-calendar-events/${ctx.hashedId}`,
      ctx.secret,
      {
        method: "PATCH",
        body: JSON.stringify({
          allDay: false,
          startAt: "2026-10-17T19:00:00.000Z",
          endAt: "2026-10-17T20:45:00.000Z",
        }),
      },
    );
    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    const [meeting] = await db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId));
    assert.equal(meeting?.startAt?.toISOString(), "2026-10-17T19:00:00.000Z");
    assert.equal(meeting?.endAt?.toISOString(), "2026-10-17T20:45:00.000Z");
    assert.equal(meeting?.title, "Neighbours over for drinks");
  } finally {
    await cleanup(ctx.workspaceId, ctx.userId);
  }
});
