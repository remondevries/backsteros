import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";

import { eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import {
  projects,
  tasks,
  timeEntrySyncs,
  users,
  workspaceIntegrationSecrets,
  workspaces,
} from "../db/schema.js";
import { applyReplicationRow } from "../services/core-replication/apply.js";
import * as projectService from "../services/tasks-projects.js";
import * as taskLabelService from "../services/task-labels.js";
import * as timeEntryService from "../services/time-entries/index.js";
import {
  getProjectTimeSyncStatus,
  pushPendingTimeEntries,
} from "../services/time-sync.js";

type Sheet = { id: number; begin: string; end: string; project: number; activity: number; description: string };

function fakeKimai() {
  const sheets = new Map<number, Sheet>();
  const state = { nextId: 1, loseAnswer: false, status: 0, posts: 0 };
  const json = (body: unknown, status = 200) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api", "");
    const method = init?.method ?? "GET";
    if (path === "/users/me") return json({ id: 1, username: "me", timezone: "Europe/Amsterdam" });
    if (state.status) return json({ message: "no" }, state.status);
    if (path === "/timesheets" && method === "GET") {
      return json([...sheets.values()].map((sheet) => ({ ...sheet, begin: `${sheet.begin}+0100` })));
    }
    if (path === "/timesheets") {
      state.posts += 1;
      const sheet = { ...JSON.parse(String(init?.body)), id: state.nextId++ };
      sheets.set(sheet.id, sheet);
      if (state.loseAnswer) throw new Error("socket closed");
      return json(sheet);
    }
    const id = Number(path.split("/")[2]);
    if (!sheets.has(id)) return json({}, 404);
    if (method === "DELETE") {
      sheets.delete(id);
      return json(null, 204);
    }
    sheets.set(id, { ...sheets.get(id)!, ...JSON.parse(String(init?.body)) });
    return json(sheets.get(id));
  }) as typeof fetch;
  return { sheets, state, fetchImpl };
}

async function seed(context: TestContext) {
  const userId = `user-${randomUUID()}`;
  const workspaceId = `ws-${randomUUID()}`;
  const projectId = `project-${randomUUID()}`;
  const taskId = `task-${randomUUID()}`;
  context.after(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });
  await db.insert(users).values({ id: userId, clerkId: `clerk-${userId}`, email: `${userId}@test.com` });
  await db.insert(workspaces).values({ id: workspaceId, name: "Time sync", slug: `s-${randomUUID()}`, ownerUserId: userId });
  await db.insert(workspaceIntegrationSecrets).values({
    workspaceId,
    binarycocoaBaseUrl: "https://time.example.com",
    binarycocoaApiToken: "token",
  });
  await db.insert(projects).values({ id: projectId, workspaceId, key: "ZN", name: "Zenner" });
  await db.insert(tasks).values({ id: taskId, workspaceId, projectId, title: "Fix the form", number: 1, status: "backlog" });
  const coding = await taskLabelService.createTaskLabel(workspaceId, { name: "Coding" });
  const bugs = await taskLabelService.createTaskLabel(workspaceId, { name: "Bugs", parentId: coding!.id });
  await taskLabelService.updateTaskLabel(workspaceId, coding!.id, { timeSyncActivityId: "2" });
  const setLabels = (labelIds: string[]) => db.update(tasks).set({ labelIds }).where(eq(tasks.id, taskId));
  // The activity sits on the parent label.
  await setLabels([bugs!.id]);
  const add = (startedAt: string, endedAt: string, extra = {}) =>
    timeEntryService.createTimeEntry(workspaceId, {
      entityType: "task",
      entityId: taskId,
      startedAt,
      endedAt,
      ...extra,
    });
  const link = () =>
    projectService.updateProject(workspaceId, projectId, {
      timeSyncProvider: "binarycocoa",
      timeSyncProjectId: "125",
    });
  return { workspaceId, projectId, add, link, setLabels, bugsId: bugs!.id };
}

test("linked projects send new time once and follow edits and deletes", async (context) => {
  const { workspaceId, projectId, add, link } = await seed(context);
  const kimai = fakeKimai();
  const push = () => pushPendingTimeEntries(workspaceId, kimai.fetchImpl);

  await add("2026-12-01T09:00:00Z", "2026-12-01T10:00:00Z");
  await projectService.updateProject(workspaceId, projectId, { timeSyncProvider: "binarycocoa" });
  assert.deepEqual(await push(), { sent: 0, failed: 0 });
  await link();
  // Added before the link was complete: stays home.
  assert.deepEqual(await push(), { sent: 0, failed: 0 });

  const entry = await add("2026-12-30T14:33:00Z", "2026-12-30T15:16:00Z", { note: "Checked it" });
  await add("2026-12-30T16:00:00Z", "2026-12-30T16:00:20Z");
  assert.ok(entry);
  assert.deepEqual(await push(), { sent: 1, failed: 0 });
  assert.deepEqual(await push(), { sent: 0, failed: 0 });
  assert.deepEqual([...kimai.sheets.values()], [
    {
      id: 1,
      begin: "2026-12-30T15:33:00",
      end: "2026-12-30T16:16:00",
      project: 125,
      activity: 2,
      description: "ZN-01 Fix the form: Checked it",
    },
  ]);
  assert.deepEqual(await getProjectTimeSyncStatus(workspaceId, projectId), {
    sent: 1,
    waiting: 0,
    lastError: null,
  });

  await timeEntryService.updateTimeEntry(workspaceId, entry.id, { durationSeconds: 600 });
  await push();
  assert.equal(kimai.sheets.get(1)?.end, "2026-12-30T15:43:00");
  await timeEntryService.deleteTimeEntry(workspaceId, entry.id);
  await push();
  assert.equal(kimai.sheets.size, 0);
  assert.equal(kimai.state.posts, 1);
});

test("an end in the future waits, and an edit skips the retry delay", async (context) => {
  const { workspaceId, projectId, add, link } = await seed(context);
  const kimai = fakeKimai();
  const push = () => pushPendingTimeEntries(workspaceId, kimai.fetchImpl);
  await link();
  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();

  const entry = await add(minutesAgo(40), minutesAgo(33));
  assert.ok(entry);
  assert.deepEqual(await push(), { sent: 1, failed: 0 });
  const sentEnd = kimai.sheets.get(1)?.end;

  // Made longer than the time that has passed: not sent, and not a failure.
  const edit = (durationSeconds: number) =>
    timeEntryService.updateTimeEntry(workspaceId, entry.id, { durationSeconds });
  await edit(61 * 60);
  assert.deepEqual(await push(), { sent: 0, failed: 0 });
  assert.equal(kimai.sheets.get(1)?.end, sentEnd);
  assert.deepEqual(await getProjectTimeSyncStatus(workspaceId, projectId), {
    sent: 1,
    waiting: 1,
    lastError: null,
  });

  await edit(20 * 60);
  kimai.state.status = 400;
  assert.deepEqual(await push(), { sent: 0, failed: 1 });
  kimai.state.status = 0;
  assert.deepEqual(await push(), { sent: 0, failed: 0 });
  await edit(30 * 60);
  assert.deepEqual(await push(), { sent: 1, failed: 0 });
  assert.notEqual(kimai.sheets.get(1)?.end, sentEnd);
  assert.equal(kimai.state.posts, 1);
});

test("a lost answer does not create the entry twice, and errors are kept", async (context) => {
  const { workspaceId, projectId, add, link } = await seed(context);
  const kimai = fakeKimai();
  const push = () => pushPendingTimeEntries(workspaceId, kimai.fetchImpl);
  const retryNow = () =>
    db.update(timeEntrySyncs).set({ nextAttemptAt: null }).where(eq(timeEntrySyncs.workspaceId, workspaceId));
  await link();
  await add("2026-12-30T14:33:00Z", "2026-12-30T15:16:00Z");

  kimai.state.loseAnswer = true;
  await assert.rejects(push());
  kimai.state.loseAnswer = false;
  assert.deepEqual(await push(), { sent: 0, failed: 0 });
  await retryNow();
  assert.deepEqual(await push(), { sent: 1, failed: 0 });
  assert.equal(kimai.sheets.size, 1);

  await add("2026-12-30T17:00:00Z", "2026-12-30T17:30:00Z");
  kimai.state.status = 403;
  assert.deepEqual(await push(), { sent: 0, failed: 1 });
  const status = await getProjectTimeSyncStatus(workspaceId, projectId);
  assert.equal(status.waiting, 1);
  assert.match(status.lastError ?? "", /may not use the API/);
});

test("the task's label decides the activity, and an entry waits for one", async (context) => {
  const { workspaceId, projectId, add, link, setLabels, bugsId } = await seed(context);
  const kimai = fakeKimai();
  const push = async () => {
    await db.update(timeEntrySyncs).set({ nextAttemptAt: null }).where(eq(timeEntrySyncs.workspaceId, workspaceId));
    return pushPendingTimeEntries(workspaceId, kimai.fetchImpl);
  };
  await link();
  await setLabels([]);
  await add("2026-12-30T14:00:00Z", "2026-12-30T15:00:00Z");
  assert.deepEqual(await push(), { sent: 0, failed: 1 });
  const waiting = await getProjectTimeSyncStatus(workspaceId, projectId);
  assert.equal(waiting.waiting, 1);
  assert.match(waiting.lastError ?? "", /no label with a BinaryCocoa activity/);
  assert.equal(kimai.state.posts, 0);

  await taskLabelService.updateTaskLabel(workspaceId, bugsId, { timeSyncActivityId: "7" });
  await setLabels([bugsId]);
  assert.deepEqual(await push(), { sent: 1, failed: 0 });
  assert.equal(kimai.sheets.get(1)?.activity, 7);
  assert.equal((await getProjectTimeSyncStatus(workspaceId, projectId)).lastError, null);

  // Unlabelled work falls back to the project's own label.
  await setLabels([]);
  await db.update(projects).set({ labelIds: [bugsId] }).where(eq(projects.id, projectId));
  await add("2026-12-30T16:00:00Z", "2026-12-30T17:00:00Z");
  assert.deepEqual(await push(), { sent: 1, failed: 0 });
  assert.equal(kimai.sheets.get(2)?.activity, 7);
});

test("turning time sync off clears the link", async (context) => {
  const { workspaceId, projectId, link } = await seed(context);
  await link();
  await projectService.updateProject(workspaceId, projectId, { timeSyncProvider: null });
  const [row] = await db.select().from(projects).where(eq(projects.id, projectId));
  assert.equal(row?.timeSyncProjectId, null);
  assert.equal(row?.timeSyncSince, null);
});

test("a peer's older copy of the connections does not erase a saved one", async (context) => {
  const { workspaceId } = await seed(context);
  const read = async () => {
    const [found] = await sqlClient`SELECT row_to_json(t) AS row FROM workspace_integration_secrets t WHERE workspace_id = ${workspaceId}`;
    return found!.row as Record<string, unknown>;
  };
  const saved = await read();
  assert.ok((saved.column_changed_at as Record<string, number>).binarycocoa_api_token);

  await applyReplicationRow("workspace_integration_secrets", {
    ...saved,
    binarycocoa_base_url: null,
    binarycocoa_api_token: null,
    github_api_token: "refreshed",
    column_changed_at: { github_api_token: Date.now() + 5_000 },
    updated_at: new Date(Date.now() + 5_000).toISOString(),
  });
  const merged = await read();
  assert.equal(merged.binarycocoa_api_token, "token");
  assert.equal(merged.github_api_token, "refreshed");
});
