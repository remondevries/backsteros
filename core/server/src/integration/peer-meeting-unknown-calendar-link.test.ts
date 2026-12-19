/**
 * A peer meeting update that links a Google agenda block this core has
 * soft-deleted must apply (keeping the local link) instead of blocking the
 * ordered sync-events feed with UNKNOWN_EXTERNAL_CALENDAR_EVENT.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import {
  externalCalendarEvents,
  meetings,
  mutationReceipts,
  users,
  workspaces,
} from "../db/schema.js";
import { applyPeerSyncEvent } from "../services/core-replication/sync-event-replication.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";
process.env.CORE_REPLICATION_RECONCILE = "0";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
  await sqlClient.end();
});

test("peer meeting update with a locally deleted calendar link applies and keeps the link", async () => {
  const userId = id("user");
  const workspaceId = id("workspace");
  const eventId = id("gcal");
  const meetingId = id("meeting");

  await db.insert(users).values({ id: userId, clerkId: id("clerk"), email: `${userId}@example.test` });
  await db.insert(workspaces).values({ id: workspaceId, name: "Peer meeting WS", slug: id("peer-meeting"), ownerUserId: userId });

  try {
    const start = new Date("2026-11-24T15:00:00Z");
    await db.insert(externalCalendarEvents).values({
      id: eventId,
      workspaceId,
      provider: "google",
      calendarId: "owner@example.test",
      externalId: id("ext"),
      title: "Daily Briefing",
      startAt: start,
      endAt: new Date(start.getTime() + 15 * 60_000),
      // Google dropped the occurrence on this core.
      deletedAt: new Date("2026-12-14T09:10:17Z"),
    });
    const createdAt = new Date("2026-12-14T09:09:07Z");
    await db.insert(meetings).values({
      id: meetingId,
      workspaceId,
      title: "Daily Briefing",
      startAt: start,
      externalCalendarEventId: eventId,
      createdAt,
      updatedAt: createdAt,
    });

    const eventUpdatedAt = new Date("2026-12-19T09:19:06Z");
    const result = await applyPeerSyncEvent(workspaceId, {
      cursor: 45137,
      mutationId: id("mut"),
      deviceId: "peer-test",
      entity: "meeting",
      entityId: meetingId,
      operation: "upsert",
      payload: {
        id: meetingId,
        title: "Daily Briefing",
        notes: "Notes written on the cloud",
        external_calendar_event_id: eventId,
        updated_at: eventUpdatedAt.toISOString(),
      },
      createdAt: eventUpdatedAt,
    });
    assert.equal(result, "applied");

    const [row] = await db.select().from(meetings).where(eq(meetings.id, meetingId));
    assert.equal(row?.notes, "Notes written on the cloud");
    assert.equal(row?.externalCalendarEventId, eventId, "local link kept");
  } finally {
    await db.delete(mutationReceipts).where(eq(mutationReceipts.workspaceId, workspaceId));
    await db.delete(meetings).where(eq(meetings.workspaceId, workspaceId));
    await db.delete(externalCalendarEvents).where(eq(externalCalendarEvents.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  }
});
