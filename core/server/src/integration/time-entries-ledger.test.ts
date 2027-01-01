import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { and, eq, isNull } from "drizzle-orm";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  contacts,
  projects,
  taskActivities,
  tasks,
  timeEntries,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import * as timeEntryService from "../services/time-entries/index.js";
import { applySyncChange } from "../services/sync/apply-sync-change.js";
import { autoStopTaskTimerOnStatus } from "../services/task-activities.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
  await sqlClient.end();
});

async function json(
  app: ReturnType<typeof createApp>,
  path: string,
  token: string | null,
  init: RequestInit = {},
) {
  const response = await app.request(path, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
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
  const projectId = id("project");
  const taskId = id("task");
  const secret = `sk_live_${randomUUID().replaceAll("-", "")}`;

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `${userId}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Timer ledger",
    slug: id("timer"),
    ownerUserId: userId,
  });
  await db.insert(apiKeys).values({
    id: id("key"),
    workspaceId,
    userId,
    name: "owner",
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes: ["tasks:read", "tasks:write"],
  });
  await db.insert(projects).values({
    id: projectId,
    workspaceId,
    key: `T${randomUUID().slice(0, 4).toUpperCase()}`,
    name: "Timer",
    type: "general",
  });
  await db.insert(tasks).values({
    id: taskId,
    workspaceId,
    projectId,
    number: 1,
    title: "Ledger task",
    status: "in_progress",
    priority: 0,
    sortOrder: 0,
  });

  return { workspaceId, taskId, secret, app: createApp() };
}

async function ageTimer(workspaceId: string, entryId: string, seconds: number) {
  const startedAt = new Date(Date.now() - seconds * 1000);
  await db
    .update(timeEntries)
    .set({ startedAt, updatedAt: startedAt })
    .where(and(eq(timeEntries.workspaceId, workspaceId), eq(timeEntries.id, entryId)));
}

test("ledger start/checkpoint/stop keeps task cache = SUM(time_entries)", async () => {
  const { workspaceId, taskId, secret, app } = await seed();

  const started = await timeEntryService.startOpenTimeEntry(workspaceId, {
    entityType: "task",
    entityId: taskId,
    source: "timer",
  });
  assert.ok(started);
  assert.equal(started!.endedAt, null);

  const checkpoint = await json(
    app,
    `/api/v1/time-entries/${started!.id}/checkpoint`,
    secret,
    {
      method: "POST",
      body: JSON.stringify({ durationSeconds: 120 }),
    },
  );
  assert.equal(checkpoint.status, 200);

  const afterCheckpoint = await timeEntryService.sumEntityDurationSeconds(
    workspaceId,
    "task",
    taskId,
  );
  const [taskAfterCheckpoint] = await db
    .select({
      trackedDurationSeconds: tasks.trackedDurationSeconds,
    })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
    .limit(1);
  assert.equal(afterCheckpoint, 120);
  assert.equal(taskAfterCheckpoint?.trackedDurationSeconds, 120);

  await ageTimer(workspaceId, started!.id, 150);
  const stopped = await json(
    app,
    `/api/v1/time-entries/${started!.id}/stop`,
    secret,
    {
      method: "POST",
      body: JSON.stringify({ durationSeconds: 150 }),
    },
  );
  assert.equal(stopped.status, 200);

  const sum = await timeEntryService.sumEntityDurationSeconds(
    workspaceId,
    "task",
    taskId,
  );
  const [task] = await db
    .select({
      trackedDurationSeconds: tasks.trackedDurationSeconds,
    })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
    .limit(1);
  assert.equal(sum, 150);
  assert.equal(task?.trackedDurationSeconds, 150);

  const open = await timeEntryService.findOpenTimeEntry(
    workspaceId,
    "task",
    taskId,
  );
  assert.equal(open, null);
});

test("PATCH trackedDurationSeconds becomes an adjustment and refreshes cache", async () => {
  const { workspaceId, taskId, secret, app } = await seed();

  const patched = await json(app, `/api/v1/tasks/${taskId}`, secret, {
    method: "PATCH",
    body: JSON.stringify({ trackedDurationSeconds: 90 }),
  });
  assert.equal(patched.status, 200);
  assert.equal(
    (patched.body as { trackedDurationSeconds?: number } | null)
      ?.trackedDurationSeconds,
    90,
  );

  const [adjustment] = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.entityId, taskId),
        eq(timeEntries.source, "adjustment"),
        isNull(timeEntries.deletedAt),
      ),
    )
    .limit(1);
  assert.ok(adjustment);
  assert.equal(adjustment!.durationSeconds, 90);
  assert.ok(adjustment!.endedAt);

  const sum = await timeEntryService.sumEntityDurationSeconds(
    workspaceId,
    "task",
    taskId,
  );
  assert.equal(sum, 90);
});

test("autoStop closes orphan ledger open when activity stop never landed", async () => {
  const { workspaceId, taskId } = await seed();

  const started = await timeEntryService.startOpenTimeEntry(workspaceId, {
    entityType: "task",
    entityId: taskId,
    source: "timer",
    durationSeconds: 40,
  });
  assert.ok(started);

  // Simulate chrome ledger stop activity missing: leave activities empty,
  // keep the open ledger row.
  const result = await autoStopTaskTimerOnStatus(
    workspaceId,
    taskId,
    db,
    new Date(started!.startedAt.getTime() + 60_000),
  );
  assert.ok(result);

  const open = await timeEntryService.findOpenTimeEntry(
    workspaceId,
    "task",
    taskId,
  );
  assert.equal(open, null);

  const sum = await timeEntryService.sumEntityDurationSeconds(
    workspaceId,
    "task",
    taskId,
  );
  const [task] = await db
    .select({
      trackedDurationSeconds: tasks.trackedDurationSeconds,
    })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
    .limit(1);
  assert.equal(sum, task?.trackedDurationSeconds);
  assert.ok((sum ?? 0) >= 40);
});

test("list ?open=true aliases openOnly and returns only open rows", async () => {
  const { workspaceId, taskId, secret, app } = await seed();

  const openRow = await timeEntryService.startOpenTimeEntry(workspaceId, {
    entityType: "task",
    entityId: taskId,
    source: "timer",
  });
  assert.ok(openRow);
  await timeEntryService.stopTimeEntryById(workspaceId, openRow!.id, {
    durationSeconds: 10,
  });
  const stillOpen = await timeEntryService.startOpenTimeEntry(workspaceId, {
    entityType: "task",
    entityId: taskId,
    source: "timer",
  });
  assert.ok(stillOpen);

  const listed = await json(
    app,
    `/api/v1/time-entries?entityType=task&entityId=${encodeURIComponent(taskId)}&open=true`,
    secret,
  );
  assert.equal(listed.status, 200);
  const entries = (listed.body as { entries?: Array<{ id: string; endedAt: string | null }> })
    ?.entries;
  assert.ok(Array.isArray(entries));
  assert.equal(entries!.length, 1);
  assert.equal(entries![0]!.id, stillOpen!.id);
  assert.equal(entries![0]!.endedAt, null);
});

test("autoStop on multi-day stale open records elapsed wall time", async () => {
  const { workspaceId, taskId } = await seed();

  const started = await timeEntryService.startOpenTimeEntry(workspaceId, {
    entityType: "task",
    entityId: taskId,
    source: "timer",
  });
  assert.ok(started);

  const checkpointAt = new Date("2026-11-24T12:06:14.258Z");
  await db
    .update(timeEntries)
    .set({
      durationSeconds: 5034,
      startedAt: new Date("2026-11-24T10:41:54.368Z"),
      updatedAt: checkpointAt,
    })
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, started!.id),
      ),
    );

  const stopAt = new Date("2026-11-30T18:00:00.000Z");
  const result = await autoStopTaskTimerOnStatus(
    workspaceId,
    taskId,
    db,
    stopAt,
  );
  assert.ok(result);

  const [closed] = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, started!.id),
      ),
    )
    .limit(1);
  assert.ok(closed?.endedAt);
  assert.equal(closed!.durationSeconds, Math.round((stopAt.getTime() - closed!.startedAt.getTime()) / 1000));

  const sum = await timeEntryService.sumEntityDurationSeconds(
    workspaceId,
    "task",
    taskId,
  );
  assert.equal(sum, Math.round((stopAt.getTime() - closed!.startedAt.getTime()) / 1000));
});

test("autoStop on actively checkpointed entry records elapsed wall time", async () => {
  const { workspaceId, taskId } = await seed();

  const started = await timeEntryService.startOpenTimeEntry(workspaceId, {
    entityType: "task",
    entityId: taskId,
    source: "timer",
  });
  assert.ok(started);

  const checkpointAt = new Date("2026-11-30T17:59:30.000Z");
  await db
    .update(timeEntries)
    .set({
      durationSeconds: 100,
      startedAt: new Date(checkpointAt.getTime() - 100_000),
      updatedAt: checkpointAt,
    })
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, started!.id),
      ),
    );

  const stopAt = new Date("2026-11-30T18:00:00.000Z");
  await autoStopTaskTimerOnStatus(workspaceId, taskId, db, stopAt);

  const [closed] = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, started!.id),
      ),
    )
    .limit(1);
  assert.ok(closed?.endedAt);
  assert.equal(closed!.durationSeconds, 130);
});

test("late checkpoint after stop does not change the stopped row", async () => {
  const { workspaceId, taskId, secret, app } = await seed();

  const started = await timeEntryService.startOpenTimeEntry(workspaceId, {
    entityType: "task",
    entityId: taskId,
    source: "timer",
  });
  assert.ok(started);

  await ageTimer(workspaceId, started!.id, 42);
  const stopped = await json(
    app,
    `/api/v1/time-entries/${started!.id}/stop`,
    secret,
    {
      method: "POST",
      body: JSON.stringify({ durationSeconds: 42 }),
    },
  );
  assert.equal(stopped.status, 200);

  const late = await json(
    app,
    `/api/v1/time-entries/${started!.id}/checkpoint`,
    secret,
    {
      method: "POST",
      body: JSON.stringify({ durationSeconds: 9999 }),
    },
  );
  assert.equal(late.status, 400);

  const [row] = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, started!.id),
      ),
    )
    .limit(1);
  assert.equal(row!.durationSeconds, 42);
  assert.ok(row!.endedAt);
});

test("concurrent stop vs checkpoint: stopped duration wins", async () => {
  const { workspaceId, taskId, secret, app } = await seed();

  const started = await timeEntryService.startOpenTimeEntry(workspaceId, {
    entityType: "task",
    entityId: taskId,
    source: "timer",
  });
  assert.ok(started);

  await db
    .update(timeEntries)
    .set({ durationSeconds: 50, updatedAt: new Date() })
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, started!.id),
      ),
    );

  const [stopRes, checkpointRes] = await Promise.all([
    json(app, `/api/v1/time-entries/${started!.id}/stop`, secret, {
      method: "POST",
      body: JSON.stringify({ durationSeconds: 50 }),
    }),
    json(app, `/api/v1/time-entries/${started!.id}/checkpoint`, secret, {
      method: "POST",
      body: JSON.stringify({ durationSeconds: 9000 }),
    }),
  ]);

  assert.ok(stopRes.status === 200 || checkpointRes.status === 200);

  const [row] = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, started!.id),
      ),
    )
    .limit(1);
  assert.ok(row!.endedAt, "entry must be closed");
  assert.notEqual(row!.durationSeconds, 9000);
  assert.ok(row!.durationSeconds <= 200);
});

type FeedRow = {
  id: string;
  type: string;
  createdAt: string;
  data: { durationSeconds?: number; status?: string };
};

async function timerFeed(
  app: ReturnType<typeof createApp>,
  secret: string,
  taskId: string,
) {
  const [perTask, unified] = await Promise.all([
    json(app, `/api/v1/tasks/${taskId}/activities`, secret),
    json(app, `/api/v1/activities?taskId=${taskId}`, secret),
  ]);
  const timers = (body: unknown) =>
    (body as { activities: FeedRow[] }).activities.filter((row) =>
      row.type.startsWith("timer_"),
    );
  const oldestFirst = timers(perTask.body);
  assert.deepEqual(
    timers(unified.body).map((row) => row.id),
    oldestFirst.map((row) => row.id).reverse(),
  );
  return oldestFirst;
}

const storedTimerEvents = (taskId: string) =>
  db.select().from(taskActivities).where(eq(taskActivities.taskId, taskId));

test("time added afterwards shows in the activity feed and follows edits", async () => {
  const { taskId, secret, app } = await seed();
  const created = await json(app, "/api/v1/time-entries", secret, {
    method: "POST",
    body: JSON.stringify({
      entityType: "task",
      entityId: taskId,
      startedAt: "2026-12-30T14:33:00.000Z",
      endedAt: "2026-12-30T15:16:00.000Z",
    }),
  });
  assert.equal(created.status, 201);
  const entryId = (created.body as { id: string }).id;

  let feed = await timerFeed(app, secret, taskId);
  assert.deepEqual(
    feed.map((row) => [row.type, row.createdAt]),
    [
      ["timer_started", "2026-12-30T14:33:00.000Z"],
      ["timer_stopped", "2026-12-30T15:16:00.000Z"],
    ],
  );
  assert.equal(feed[1]!.data.durationSeconds, 2580);

  await json(app, `/api/v1/time-entries/${entryId}`, secret, {
    method: "PATCH",
    body: JSON.stringify({ durationSeconds: 600 }),
  });
  feed = await timerFeed(app, secret, taskId);
  assert.equal(feed[1]!.data.durationSeconds, 600);

  await json(app, `/api/v1/time-entries/${entryId}`, secret, { method: "DELETE" });
  assert.deepEqual(await timerFeed(app, secret, taskId), []);
});

test("timer events from older clients write one time entry and no activity rows", async () => {
  const { workspaceId, taskId, secret, app } = await seed();
  const post = (body: unknown) =>
    json(app, `/api/v1/tasks/${taskId}/activities`, secret, {
      method: "POST",
      body: JSON.stringify(body),
    });
  const stop = { type: "timer_stopped", data: { durationSeconds: 120 } };

  assert.equal((await post({ type: "timer_started" })).status, 201);
  assert.equal((await post({ type: "timer_started" })).status, 201);
  const timer = await timeEntryService.findOpenTimeEntry(workspaceId, "task", taskId);
  assert.ok(timer);
  await ageTimer(workspaceId, timer.id, 120);
  assert.equal((await post(stop)).status, 201);
  // A second stop finds nothing running and must not count again.
  assert.equal((await post(stop)).status, 201);

  assert.equal((await storedTimerEvents(taskId)).length, 0);
  assert.equal(
    await timeEntryService.sumEntityDurationSeconds(workspaceId, "task", taskId),
    120,
  );
  const feed = await timerFeed(app, secret, taskId);
  assert.deepEqual(
    feed.map((row) => row.type),
    ["timer_started", "timer_stopped"],
  );
  assert.equal(feed[1]!.data.status, "in_progress");

  const removed = await app.request(
    `/api/v1/tasks/${taskId}/activities/${feed[1]!.id}`,
    { method: "DELETE", headers: { authorization: `Bearer ${secret}` } },
  );
  assert.equal(removed.status, 204);
  assert.equal(
    await timeEntryService.sumEntityDurationSeconds(workspaceId, "task", taskId),
    0,
  );
});

test("changing status starts and stops one time entry", async () => {
  const { workspaceId, taskId, secret, app } = await seed();
  const setStatus = (status: string) =>
    json(app, `/api/v1/tasks/${taskId}`, secret, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    });
  assert.equal((await setStatus("in_progress")).status, 200);
  const open = await timeEntryService.findOpenTimeEntry(workspaceId, "task", taskId);
  assert.equal(open?.status, "in_progress");
  assert.equal((await setStatus("completed")).status, 200);
  const { rows } = await timeEntryService.listTimeEntries(workspaceId, {
    entityType: "task",
    entityId: taskId,
  });
  assert.equal(rows.length, 1);
  assert.ok(rows[0]!.endedAt);
  assert.equal(
    (await storedTimerEvents(taskId)).filter((row) => row.type.startsWith("timer_")).length,
    0,
  );
});

test("the activity feed pages through timers and other events in order", async () => {
  const { workspaceId, taskId, secret, app } = await seed();
  for (let hour = 1; hour <= 4; hour += 1) {
    await timeEntryService.createTimeEntry(workspaceId, {
      entityType: "task",
      entityId: taskId,
      startedAt: `2026-12-0${hour}T10:00:00.000Z`,
      endedAt: `2026-12-0${hour}T11:00:00.000Z`,
    });
    await db.insert(taskActivities).values({
      id: id("activity"),
      workspaceId,
      taskId,
      type: "priority_changed",
      data: { from: 0, to: hour },
      createdAt: new Date(`2026-12-0${hour}T10:30:00.000Z`),
    });
  }
  const seen: FeedRow[] = [];
  let cursor: string | null = null;
  do {
    const page: { body: unknown } = await json(
      app,
      `/api/v1/activities?taskId=${taskId}&limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      secret,
    );
    const body = page.body as { activities: FeedRow[]; nextCursor: string | null };
    seen.push(...body.activities);
    cursor = body.nextCursor;
  } while (cursor);
  assert.equal(seen.length, 12);
  assert.equal(new Set(seen.map((row) => row.id)).size, 12);
  assert.deepEqual(
    seen.map((row) => row.createdAt),
    seen.map((row) => row.createdAt).sort().reverse(),
  );
});

test("OS-234: every stop path saves elapsed time and attributes unassigned agent timers", async () => {
  const modes = ["rest", "patch", "activity", "status", "powersync-activity", "powersync-status"] as const;
  for (const mode of modes) {
    const { workspaceId, taskId, secret, app } = await seed();
    const contactId = id("contact");
    await db.insert(contacts).values({
      id: contactId,
      workspaceId,
      key: id("agent"),
      name: "Timer agent",
      firstName: "Timer",
    });
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    await db.update(apiKeys).set({ contactId }).where(eq(apiKeys.workspaceId, workspaceId));

    await db.update(tasks).set({ status: "backlog" }).where(eq(tasks.id, taskId));
    const start = await json(app, "/api/v1/tasks/" + taskId, secret, {
      method: "PATCH",
      body: JSON.stringify({ status: "in_progress" }),
    });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const open = await timeEntryService.findOpenTimeEntry(workspaceId, "task", taskId);
    assert.ok(open, mode);
    assert.equal(open.actorContactId, contactId, mode);
    assert.equal(open.actorUserId, null, mode);

    const startedAt = new Date(Date.now() - 435_000);
    await db.update(timeEntries)
      .set({ startedAt, updatedAt: startedAt, durationSeconds: 0, actorUserId: null, actorContactId: null })
      .where(eq(timeEntries.id, open.id));

    if (mode === "rest") {
      const res = await json(app, "/api/v1/time-entries/" + open.id + "/stop", secret, {
        method: "POST",
        body: JSON.stringify({ durationSeconds: 0 }),
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    } else if (mode === "patch") {
      const res = await json(app, "/api/v1/time-entries/" + open.id, secret, {
        method: "PATCH",
        body: JSON.stringify({
          endedAt: new Date(startedAt.getTime() + 435_400).toISOString(),
          durationSeconds: 0,
        }),
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    } else if (mode === "activity") {
      const res = await json(app, "/api/v1/tasks/" + taskId + "/activities", secret, {
        method: "POST",
        body: JSON.stringify({ type: "timer_stopped", data: { durationSeconds: 0 } }),
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    } else if (mode === "status") {
      const res = await json(app, "/api/v1/tasks/" + taskId, secret, {
        method: "PATCH",
        body: JSON.stringify({ status: "completed" }),
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    } else if (mode === "powersync-activity") {
      await applySyncChange(
        workspaceId,
        {
          entity: "task_activity",
          entity_id: id("sync"),
          operation: "upsert",
          payload: { task_id: taskId, type: "timer_stopped", data: { durationSeconds: 0 } },
          updated_at: Date.now(),
        },
        db,
        { powerSyncClientUpload: true, actingContactId: contactId },
      );
    } else {
      await applySyncChange(
        workspaceId,
        {
          entity: "task",
          entity_id: taskId,
          operation: "patch",
          payload: { status: "completed" },
          updated_at: Date.now(),
        },
        db,
        { powerSyncClientUpload: true, actingUserId: workspace!.ownerUserId },
      );
    }

    const closed = await timeEntryService.getTimeEntry(workspaceId, open.id);
    assert.ok(closed?.endedAt, mode);
    const expected = Math.round((closed.endedAt.getTime() - startedAt.getTime()) / 1000);
    assert.equal(closed.durationSeconds, expected, mode);
    assert.ok(closed.durationSeconds >= 434 && closed.durationSeconds <= 445, mode);
    if (mode === "powersync-status") {
      assert.equal(closed.actorUserId, workspace!.ownerUserId, mode);
    } else {
      assert.equal(closed.actorContactId, contactId, mode);
    }
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    assert.equal(task?.trackedDurationSeconds, expected, mode);
  }
});

test("OS-235: time-entry lists and summaries honor task and combined filters", async () => {
  const { workspaceId, taskId, secret, app } = await seed();
  const project = (await db.select().from(projects).where(eq(projects.workspaceId, workspaceId)))[0]!;
  const otherTaskId = id("task");
  await db.insert(tasks).values({
    id: otherTaskId,
    workspaceId,
    projectId: project.id,
    number: 2,
    title: "Other task",
    status: "backlog",
    priority: 0,
    sortOrder: 0,
  });
  const contactId = id("contact");
  await db.insert(contacts).values({
    id: contactId,
    workspaceId,
    key: id("contact-key"),
    name: "Filter contact",
    firstName: "Filter",
  });
  const contact = (await db.select().from(contacts).where(eq(contacts.id, contactId)))[0]!;

  const base = { workspaceId, entityType: "task", entityId: taskId, projectId: project.id, durationSeconds: 60, source: "manual" };
  const first = id("entry");
  const second = id("entry");
  const other = id("entry");
  const deleted = id("entry");
  const document = id("entry");
  await db.insert(timeEntries).values([
    { ...base, id: first, actorContactId: contactId, startedAt: new Date("2027-01-01T08:00:00Z"), endedAt: new Date("2027-01-01T08:01:00Z") },
    { ...base, id: second, durationSeconds: 0, startedAt: new Date("2027-01-01T09:00:00Z"), endedAt: null },
    { ...base, id: other, entityId: otherTaskId, projectId: null, startedAt: new Date("2027-01-01T10:00:00Z"), endedAt: new Date("2027-01-01T10:01:00Z") },
    { ...base, id: deleted, startedAt: new Date("2027-01-01T11:00:00Z"), endedAt: new Date("2027-01-01T11:01:00Z"), deletedAt: new Date() },
    { ...base, id: document, entityType: "document", projectId: null, startedAt: new Date("2027-01-01T12:00:00Z"), endedAt: new Date("2027-01-01T12:01:00Z") },
  ]);

  const list = async (params: Record<string, string>) => {
    const res = await json(app, "/api/v1/time-entries?" + new URLSearchParams(params).toString(), secret);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const body = res.body as { entries: { id: string }[]; nextCursor: string | null };
    return { ids: body.entries.map((entry) => entry.id), nextCursor: body.nextCursor };
  };

  assert.deepEqual((await list({ taskId })).ids, [second, first]);
  const taskKey = project.key + "-1";
  assert.deepEqual((await list({ taskId: taskKey })).ids, [second, first]);
  assert.deepEqual((await list({ taskId: otherTaskId })).ids, [other]);
  assert.deepEqual((await list({ taskId: "unknown-task" })).ids, []);
  assert.deepEqual((await list({ taskId, entityType: "meeting" })).ids, []);
  assert.deepEqual((await list({ taskId, entityId: otherTaskId })).ids, []);
  assert.deepEqual((await list({ taskId, openOnly: "true" })).ids, [second]);
  assert.deepEqual((await list({ taskId, open: "true" })).ids, [second]);
  assert.deepEqual((await list({ projectId: project.key })).ids, [second, first]);
  assert.deepEqual((await list({ projectId: project.id })).ids, [second, first]);
  assert.deepEqual((await list({ actorContactId: contact.key })).ids, [first]);
  assert.deepEqual((await list({ entityType: "task", entityId: taskKey })).ids, [second, first]);
  assert.deepEqual(
    (await list({ taskId, from: "2027-01-01T07:59:00Z", to: "2027-01-01T08:01:00Z" })).ids,
    [first],
  );

  const page = await list({ taskId, limit: "1" });
  assert.deepEqual(page.ids, [second]);
  assert.ok(page.nextCursor);
  const next = await list({ taskId, limit: "1", cursor: page.nextCursor });
  assert.deepEqual(next.ids, [first]);
  assert.equal(next.nextCursor, null);

  const summary = await json(app, "/api/v1/time-entries/summary?" + new URLSearchParams({ taskId: taskKey, groupBy: "entity" }).toString(), secret);
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  assert.equal((summary.body as { totalDurationSeconds: number }).totalDurationSeconds, 60);
  assert.equal((await json(app, "/api/v1/time-entries?taskId=", secret)).status, 400);
});
