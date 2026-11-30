import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { and, eq, isNull } from "drizzle-orm";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  projects,
  tasks,
  timeEntries,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import * as timeEntryService from "../services/time-entries/index.js";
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
    null,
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

test("autoStop on multi-day stale open records checkpointed duration not wall", async () => {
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
    null,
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
  assert.equal(closed!.durationSeconds, 5034);

  const sum = await timeEntryService.sumEntityDurationSeconds(
    workspaceId,
    "task",
    taskId,
  );
  assert.equal(sum, 5034);
});

test("autoStop on actively checkpointed entry adds only since last checkpoint", async () => {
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
      updatedAt: checkpointAt,
    })
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, started!.id),
      ),
    );

  const stopAt = new Date("2026-11-30T18:00:00.000Z");
  await autoStopTaskTimerOnStatus(workspaceId, taskId, null, db, stopAt);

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
