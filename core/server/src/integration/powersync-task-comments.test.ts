import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import { taskComments, tasks, users } from "../db/schema.js";
import { isLiveBacksterosDatabaseUrl } from "../services/document-search-live-url.js";
import { applyPowerSyncBatch } from "../services/sync.js";
import { createTestWorkspace } from "./test-workspace.js";

if (isLiveBacksterosDatabaseUrl(process.env.DATABASE_URL ?? "")) {
  throw new Error(
    "Refusing to run powersync-task-comments integration against live database `backsteros`. Use backsteros_test via pnpm test / test:integration.",
  );
}

const rowId = () => randomUUID().replaceAll("-", "").slice(0, 21);

test("OS-211 applyPowerSyncBatch task comments: create, edit, resolve, ownership, backdating", async (context) => {
  const ws = await createTestWorkspace("powersync-task-comments");
  const deviceId = `device-${randomUUID()}`;
  const actingUserId = ws.userId;
  const otherUserId = rowId();
  await db.insert(users).values({
    id: otherUserId,
    clerkId: `clerk-${otherUserId}`,
    email: `other-${otherUserId}@example.test`,
  });
  context.after(async () => {
    await ws.cleanup();
    await db.delete(users).where(eq(users.id, otherUserId));
    await sqlClient.end();
  });

  const taskId = rowId();
  const now = new Date();
  await db.insert(tasks).values({
    id: taskId,
    workspaceId: ws.workspaceId,
    number: 1,
    title: "Comment security",
    status: "inbox",
    priority: 0,
    createdAt: now,
    updatedAt: now,
  });

  const commentId = rowId();

  // Create stamps author from acting user; strips impersonation/backdating.
  const create = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `tc-create-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "task_comments",
        op: "PUT",
        id: commentId,
        data: {
          task_id: taskId,
          body: "hello",
          author_user_id: otherUserId,
          created_at: "2020-01-01T00:00:00.000Z",
          occurred_at: "2020-01-01T00:00:00.000Z",
        },
      },
    ],
  });
  assert.deepEqual(create.skipped, []);
  const [created] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, commentId));
  assert.equal(created?.body, "hello");
  assert.equal(created?.authorUserId, actingUserId);
  assert.notEqual(
    created?.createdAt?.toISOString().slice(0, 10),
    "2020-01-01",
  );

  // Create without acting user is skipped.
  const noAuthor = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `tc-no-author-${randomUUID()}`,
    actingUserId: null,
    batch: [
      {
        table: "task_comments",
        op: "PUT",
        id: rowId(),
        data: { task_id: taskId, body: "orphan" },
      },
    ],
  });
  assert.ok(
    noAuthor.skipped.some(
      (row) => row.reason === "TASK_COMMENT_AUTHOR_REQUIRED",
    ),
  );

  // Owner can edit body.
  const edit = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `tc-edit-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "task_comments",
        op: "PATCH",
        id: commentId,
        data: { body: "updated" },
      },
    ],
  });
  assert.deepEqual(edit.skipped, []);
  const [edited] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, commentId));
  assert.equal(edited?.body, "updated");

  // Resolve intent stamps resolvedAt server-side.
  const resolve = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `tc-resolve-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "task_comments",
        op: "PATCH",
        id: commentId,
        data: { resolved: true },
      },
    ],
  });
  assert.deepEqual(resolve.skipped, []);
  const [resolved] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, commentId));
  assert.ok(
    resolved?.resolvedAt,
    `expected resolvedAt, got ${String(resolved?.resolvedAt)}`,
  );

  // resolved_at from client schema is resolve intent; server stamps its own time.
  await db
    .update(taskComments)
    .set({ resolvedAt: null })
    .where(eq(taskComments.id, commentId));
  const resolveViaAt = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `tc-resolve-at-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "task_comments",
        op: "PATCH",
        id: commentId,
        data: { resolved_at: "2020-01-01T00:00:00.000Z" },
      },
    ],
  });
  assert.deepEqual(resolveViaAt.skipped, []);
  const [resolvedViaAt] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, commentId));
  assert.ok(resolvedViaAt?.resolvedAt);
  assert.notEqual(
    resolvedViaAt?.resolvedAt?.toISOString().slice(0, 10),
    "2020-01-01",
  );

  // Non-owner cannot edit or delete.
  const hijack = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `tc-hijack-${randomUUID()}`,
    actingUserId: otherUserId,
    batch: [
      {
        table: "task_comments",
        op: "PATCH",
        id: commentId,
        data: { body: "stolen" },
      },
    ],
  });
  assert.ok(
    hijack.skipped.some((row) => row.reason === "TASK_COMMENT_NOT_OWNED"),
  );
  const [still] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, commentId));
  assert.equal(still?.body, "updated");

  const deleteOther = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `tc-del-other-${randomUUID()}`,
    actingUserId: otherUserId,
    batch: [
      {
        table: "task_comments",
        op: "DELETE",
        id: commentId,
      },
    ],
  });
  assert.ok(
    deleteOther.skipped.some((row) => row.reason === "TASK_COMMENT_NOT_OWNED"),
  );

  // Owner can delete.
  const del = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `tc-del-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "task_comments",
        op: "DELETE",
        id: commentId,
      },
    ],
  });
  assert.deepEqual(del.skipped, []);
  const [deleted] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, commentId));
  assert.ok(deleted?.deletedAt);
});
