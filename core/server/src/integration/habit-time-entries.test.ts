import assert from "node:assert/strict";
import test, { after } from "node:test";

import { db, sqlClient } from "../db/index.js";
import { projects } from "../db/schema.js";
import { formatYmdInTimeZone } from "../lib/habit-calendar.js";
import * as habitService from "../services/habits.js";
import { applySyncChange } from "../services/sync/apply-sync-change.js";
import { createTestWorkspace, testId } from "./test-workspace.js";

after(async () => {
  await sqlClient.end();
});

type Entry = {
  id: string;
  entityId: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  source: string;
  projectId: string | null;
  actorUserId: string | null;
};

const MINUTE = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString();

async function setup(context: { after: (fn: () => Promise<void>) => void }) {
  const ws = await createTestWorkspace("habit-time");
  context.after(ws.cleanup);
  const projectId = testId("project");
  await db.insert(projects).values({
    id: projectId,
    workspaceId: ws.workspaceId,
    key: "HLT",
    name: "Health",
    status: "active",
    type: "general",
  });
  const habit = await ws.call("POST", "/api/v1/habits", { title: "Workout", projectId });
  assert.equal(habit.status, 201, JSON.stringify(habit.body));
  const habitId = String(habit.body?.id);
  const taskId = String(habit.body?.todayTaskId);
  const dueYmd = formatYmdInTimeZone(new Date(), "Europe/Amsterdam");

  const record = (body: Record<string, unknown>) =>
    ws.call("POST", `/api/v1/habits/${habitId}/days`, { dueYmd, status: "completed", ...body });
  /** As the journal loads its log: every entry of a stretch of time. */
  const entries = async () => {
    const list = await ws.call("GET", `/api/v1/time-entries?from=${ago(3 * 1440)}&to=${ago(-60)}`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    return list.body?.entries as Entry[];
  };
  const task = async () => (await ws.call("GET", `/api/v1/tasks/${taskId}`)).body!;
  return { ws, projectId, habitId, taskId, dueYmd, record, entries, task };
}

test("checking off a habit logs 15 minutes ending at the check-off", async (context) => {
  const { ws, projectId, taskId, record, entries, task } = await setup(context);
  const done = await record({});
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const [entry, ...others] = await entries();
  assert.equal(others.length, 0);
  assert.equal(entry!.id, done.body?.habitTimeEntryId);
  assert.equal(entry!.entityId, taskId);
  assert.equal(entry!.source, "habit");
  assert.equal(entry!.projectId, projectId);
  assert.equal(entry!.actorUserId, ws.userId);
  assert.equal(entry!.durationSeconds, 900);
  assert.equal(entry!.endedAt, done.body?.completedAt);
  assert.equal(Date.parse(entry!.endedAt) - Date.parse(entry!.startedAt), 15 * MINUTE);

  assert.equal(done.body?.trackedDurationSeconds, 900);
  assert.equal((await task()).habitTimeEntryId, entry!.id);
  const list = await ws.call("GET", "/api/v1/tasks");
  const listed = (list.body?.tasks as Record<string, unknown>[]).find((row) => row.id === taskId);
  assert.equal(listed?.habitTimeEntryId, entry!.id);
});

test("an agent can say when it was done and correct it later", async (context) => {
  const { ws, record, entries, task } = await setup(context);
  const startedAt = ago(120);
  const first = await record({ startedAt, durationSeconds: 1620 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const entryId = String(first.body?.habitTimeEntryId);
  let [entry] = await entries();
  assert.equal(entry!.startedAt, startedAt);
  assert.equal(entry!.durationSeconds, 1620);
  assert.equal(first.body?.completedAt, entry!.endedAt);

  // The same day again: one entry, with the new times.
  const completedAt = ago(30);
  const again = await record({ completedAt });
  assert.equal(again.body?.habitTimeEntryId, entryId);
  assert.equal(again.body?.completedAt, completedAt);
  let all = await entries();
  assert.equal(all.length, 1);
  assert.equal(all[0]!.endedAt, completedAt);
  assert.equal(all[0]!.durationSeconds, 1620);

  // Edited as the journal does; checking off again keeps the edit.
  const patched = await ws.call("PATCH", `/api/v1/time-entries/${entryId}`, {
    startedAt: ago(200),
    endedAt: ago(190),
    durationSeconds: 600,
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body?.source, "habit");
  await record({});
  all = await entries();
  assert.equal(all.length, 1);
  assert.equal(all[0]!.startedAt, patched.body?.startedAt);
  assert.equal(all[0]!.durationSeconds, 600);

  // Deleted by hand: a task edit leaves it gone, checking off again restores it.
  await ws.call("DELETE", `/api/v1/time-entries/${entryId}`);
  assert.equal((await task()).habitTimeEntryId, null);
  await ws.call("PATCH", `/api/v1/tasks/${all[0]!.entityId}`, { status: "completed" });
  assert.equal((await entries()).length, 0);
  await record({});
  [entry] = await entries();
  assert.equal(entry!.id, entryId);
});

test("unchecking or deleting the day removes only its own entry", async (context) => {
  const { ws, taskId, record, entries, task } = await setup(context);
  const manual = await ws.call("POST", "/api/v1/time-entries", {
    entityType: "task",
    entityId: taskId,
    startedAt: ago(300),
    endedAt: ago(290),
  });
  assert.equal(manual.status, 201, JSON.stringify(manual.body));
  const left = async () => (await entries()).map((row) => row.id);

  await record({});
  assert.equal((await left()).length, 2);
  const skipped = await record({ status: "canceled" });
  assert.equal(skipped.status, 200, JSON.stringify(skipped.body));
  assert.equal(skipped.body?.habitTimeEntryId, null);
  assert.equal(skipped.body?.trackedDurationSeconds, 600);
  assert.deepEqual(await left(), [manual.body?.id]);

  // Firm checks a day on and off through the task itself.
  const checked = await ws.call("PATCH", `/api/v1/tasks/${taskId}`, { status: "completed" });
  assert.equal(typeof checked.body?.habitTimeEntryId, "string", JSON.stringify(checked.body));
  assert.equal((await left()).length, 2);
  const reopened = await ws.call("PATCH", `/api/v1/tasks/${taskId}`, { status: "ready_to_start" });
  assert.equal(reopened.body?.habitTimeEntryId, null);
  assert.equal((await task()).completedAt, null);
  assert.deepEqual(await left(), [manual.body?.id]);

  await record({});
  assert.equal((await ws.call("DELETE", `/api/v1/tasks/${taskId}`)).status, 204);
  assert.deepEqual(await left(), [manual.body?.id]);
});

test("impossible times are refused and change nothing", async (context) => {
  const { ws, taskId, record, entries, task } = await setup(context);
  for (const body of [
    { completedAt: ago(-10) },
    { startedAt: ago(5), durationSeconds: 3600 },
    { startedAt: ago(5), completedAt: ago(10) },
    { durationSeconds: 0 },
    { durationSeconds: 86_401 },
    { startedAt: ago(60), completedAt: ago(30), durationSeconds: 60 },
    { status: "canceled", durationSeconds: 600 },
  ]) {
    const refused = await record(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
  assert.notEqual((await task()).status, "completed");
  assert.equal((await entries()).length, 0);

  // Only a check-off makes an entry with this source.
  const faked = await ws.call("POST", "/api/v1/time-entries", {
    entityType: "task",
    entityId: taskId,
    startedAt: ago(10),
    endedAt: ago(5),
    source: "habit",
  });
  assert.equal(faked.status, 400);
});

test("a day without a task yet, and ordinary tasks", async (context) => {
  const { ws, projectId, record, entries } = await setup(context);
  const yesterday = formatYmdInTimeZone(new Date(Date.now() - 1440 * MINUTE), "Europe/Amsterdam");
  const completedAt = ago(1440);
  const created = await record({ dueYmd: yesterday, completedAt, durationSeconds: 600 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body?.completedAt, completedAt);
  const all = await entries();
  assert.equal(all.length, 1);
  assert.equal(all[0]!.endedAt, completedAt);

  const plain = await ws.call("POST", "/api/v1/tasks", { title: "Plain", projectId });
  const finished = await ws.call("PATCH", `/api/v1/tasks/${plain.body?.id}`, {
    status: "completed",
  });
  assert.equal(finished.body?.habitTimeEntryId, null);
  assert.equal((await entries()).length, 1);
});

test("the leader logs the time local-core sends; a replica leaves it to replication", async (context) => {
  const { ws, habitId, taskId, dueYmd, entries, task } = await setup(context);
  const startedAt = ago(90);
  const input = { dueYmd, status: "completed" as const, startedAt, durationSeconds: 1200 };
  const existing = await habitService.findHabitTaskForDueYmd(ws.workspaceId, habitId, dueYmd);
  const payload = await habitService.buildHabitDayTaskSyncPayload(
    ws.workspaceId,
    habitId,
    input,
    taskId,
    existing,
  );
  const change = {
    entity: "task" as const,
    entity_id: taskId,
    operation: "upsert" as const,
    payload: payload!,
    updated_at: Date.now(),
  };
  await applySyncChange(ws.workspaceId, change, db, { peerReplay: { updatedAt: new Date() } });
  assert.equal((await entries()).length, 0);
  assert.equal(
    (await task()).completedAt,
    new Date(Date.parse(startedAt) + 1200_000).toISOString(),
  );

  await applySyncChange(ws.workspaceId, change, db);
  const [entry] = await entries();
  assert.equal(entry!.startedAt, startedAt);
  assert.equal(entry!.durationSeconds, 1200);
  assert.equal((await task()).habitTimeEntryId, entry!.id);
});
