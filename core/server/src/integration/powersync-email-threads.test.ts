import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { and, eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import {
  emailThreadComments,
  emailThreads,
  users,
} from "../db/schema.js";
import {
  agentActorClerkIdForApiKey,
  agentActorClerkIdForContact,
  ensureAgentActorUserId,
  ensureAgentActorUserIdForContact,
} from "../lib/acting-user.js";
import { isLiveBacksterosDatabaseUrl } from "../services/document-search-live-url.js";
import { applyPowerSyncBatch } from "../services/sync.js";
import { createTestWorkspace } from "./test-workspace.js";

if (isLiveBacksterosDatabaseUrl(process.env.DATABASE_URL ?? "")) {
  throw new Error(
    "Refusing to run powersync-email-threads integration against live database `backsteros`. Use backsteros_test via pnpm test:integration.",
  );
}

const rowId = () => randomUUID().replaceAll("-", "").slice(0, 21);

test("OS-210 applyPowerSyncBatch email threads: status, marker, ownership, FKs", async (context) => {
  const ws = await createTestWorkspace("powersync-email");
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
  });

  // Seed a thread row (clients cannot insert via PowerSync).
  const threadId = rowId();
  const inboxId = "inbox-test";
  const threadKey = "thr-test";
  const now = new Date();
  await db.insert(emailThreads).values({
    id: threadId,
    workspaceId: ws.workspaceId,
    inboxId,
    threadKey,
    number: 1,
    status: "triage",
    priority: 0,
    inboxUpdatedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  const ownCommentId = rowId();
  await db.insert(emailThreadComments).values({
    id: ownCommentId,
    workspaceId: ws.workspaceId,
    emailThreadId: threadId,
    body: "mine",
    author: "user",
    authorUserId: actingUserId,
    createdAt: now,
    updatedAt: now,
  });
  const agentCommentId = rowId();
  await db.insert(emailThreadComments).values({
    id: agentCommentId,
    workspaceId: ws.workspaceId,
    emailThreadId: threadId,
    body: "agent note",
    author: "agent",
    authorUserId: null,
    createdAt: now,
    updatedAt: now,
  });
  const otherCommentId = rowId();
  await db.insert(emailThreadComments).values({
    id: otherCommentId,
    workspaceId: ws.workspaceId,
    emailThreadId: threadId,
    body: "theirs",
    author: "user",
    authorUserId: otherUserId,
    createdAt: now,
    updatedAt: now,
  });

  // Status change + clear Updated marker.
  const statusResult = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `email-status-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "email_threads",
        op: "PATCH",
        id: threadId,
        data: {
          status: "waiting",
          acknowledge_inbox_update: true,
        },
      },
    ],
  });
  assert.equal(statusResult.ok, true);
  assert.equal(statusResult.duplicate, false);
  assert.deepEqual(statusResult.skipped, []);
  const [afterStatus] = await db
    .select()
    .from(emailThreads)
    .where(eq(emailThreads.id, threadId));
  assert.equal(afterStatus?.status, "waiting");
  assert.equal(afterStatus?.inboxUpdatedAt, null);

  // Reject setting inbox_updated_at to a timestamp.
  const markerSet = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `email-marker-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "email_threads",
        op: "PATCH",
        id: threadId,
        data: { inbox_updated_at: "2026-11-30T00:00:00.000Z" },
      },
    ],
  });
  assert.ok(
    markerSet.skipped.some(
      (row) => row.reason === "EMAIL_THREAD_INBOX_UPDATED_SET_FORBIDDEN",
    ),
  );

  // FK validation — unknown organization is skippable.
  const badOrg = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `email-org-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "email_threads",
        op: "PATCH",
        id: threadId,
        data: { organization_id: "missing-org" },
      },
    ],
  });
  assert.ok(
    badOrg.skipped.some((row) => row.reason === "ORGANIZATION_NOT_FOUND"),
  );

  // Own comment edit ok; agent + other-user rejected.
  const editOwn = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `email-edit-own-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "email_thread_comments",
        op: "PATCH",
        id: ownCommentId,
        data: { body: "updated mine" },
      },
    ],
  });
  assert.deepEqual(editOwn.skipped, []);
  const [ownRow] = await db
    .select()
    .from(emailThreadComments)
    .where(eq(emailThreadComments.id, ownCommentId));
  assert.equal(ownRow?.body, "updated mine");

  const editAgent = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `email-edit-agent-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "email_thread_comments",
        op: "PATCH",
        id: agentCommentId,
        data: { body: "hijack" },
      },
    ],
  });
  assert.ok(
    editAgent.skipped.some(
      (row) => row.reason === "EMAIL_THREAD_COMMENT_NOT_OWNED",
    ),
  );
  const [agentRow] = await db
    .select()
    .from(emailThreadComments)
    .where(eq(emailThreadComments.id, agentCommentId));
  assert.equal(agentRow?.body, "agent note");

  const editOther = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `email-edit-other-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "email_thread_comments",
        op: "DELETE",
        id: otherCommentId,
      },
    ],
  });
  assert.ok(
    editOther.skipped.some(
      (row) => row.reason === "EMAIL_THREAD_COMMENT_NOT_OWNED",
    ),
  );
  const [otherRow] = await db
    .select()
    .from(emailThreadComments)
    .where(
      and(
        eq(emailThreadComments.id, otherCommentId),
      ),
    );
  assert.equal(otherRow?.deletedAt, null);

  // Create stamps author_user_id from acting user.
  const newCommentId = rowId();
  const create = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `email-create-${randomUUID()}`,
    actingUserId,
    batch: [
      {
        table: "email_thread_comments",
        op: "PUT",
        id: newCommentId,
        data: {
          email_thread_id: threadId,
          body: "fresh",
          author: "agent",
        },
      },
    ],
  });
  assert.deepEqual(create.skipped, []);
  const [created] = await db
    .select()
    .from(emailThreadComments)
    .where(eq(emailThreadComments.id, newCommentId));
  assert.equal(created?.author, "user");
  assert.equal(created?.authorUserId, actingUserId);
  assert.equal(created?.body, "fresh");
});

test("OS-212 agent API keys get distinct actor users for comment ownership", async (context) => {
  const ws = await createTestWorkspace("powersync-agent-actor");
  const deviceId = `device-${randomUUID()}`;
  const remonUserId = ws.userId;
  const agentAKeyId = rowId();
  const agentBKeyId = rowId();
  const contactA = rowId();
  const contactB = rowId();
  const actorA = await ensureAgentActorUserIdForContact({
    contactId: contactA,
    displayName: "Agent A",
  });
  const actorB = await ensureAgentActorUserIdForContact({
    contactId: contactB,
    displayName: "Agent B",
  });
  // Key-tied path still works for unlinked service keys.
  const keyActor = await ensureAgentActorUserId({
    apiKeyId: agentAKeyId,
    displayName: "Key-only",
  });
  context.after(async () => {
    await ws.cleanup();
    await db.delete(users).where(eq(users.id, actorA));
    await db.delete(users).where(eq(users.id, actorB));
    await db.delete(users).where(eq(users.id, keyActor));
    await sqlClient.end();
  });

  assert.notEqual(actorA, remonUserId);
  assert.notEqual(actorB, remonUserId);
  assert.notEqual(actorA, actorB);
  assert.notEqual(keyActor, actorA);
  assert.equal(
    (await ensureAgentActorUserIdForContact({ contactId: contactA })),
    actorA,
  );
  const [actorRow] = await db
    .select()
    .from(users)
    .where(eq(users.id, actorA));
  assert.equal(actorRow?.clerkId, agentActorClerkIdForContact(contactA));
  assert.equal(actorRow?.role, "agent");
  const [keyRow] = await db
    .select()
    .from(users)
    .where(eq(users.id, keyActor));
  assert.equal(keyRow?.clerkId, agentActorClerkIdForApiKey(agentAKeyId));

  const threadId = rowId();
  const now = new Date();
  await db.insert(emailThreads).values({
    id: threadId,
    workspaceId: ws.workspaceId,
    inboxId: "inbox-agent",
    threadKey: "thr-agent",
    number: 1,
    status: "triage",
    priority: 0,
    createdAt: now,
    updatedAt: now,
  });
  const remonCommentId = rowId();
  await db.insert(emailThreadComments).values({
    id: remonCommentId,
    workspaceId: ws.workspaceId,
    emailThreadId: threadId,
    body: "remon note",
    author: "user",
    authorUserId: remonUserId,
    createdAt: now,
    updatedAt: now,
  });

  // Agent A cannot edit Remon's note (must not share Remon's user id).
  const hijack = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `agent-hijack-${randomUUID()}`,
    actingUserId: actorA,
    batch: [
      {
        table: "email_thread_comments",
        op: "PATCH",
        id: remonCommentId,
        data: { body: "agent rewrite" },
      },
    ],
  });
  assert.ok(
    hijack.skipped.some(
      (row) => row.reason === "EMAIL_THREAD_COMMENT_NOT_OWNED",
    ),
  );

  // Agent A can create + edit its own stamped comment; Agent B cannot.
  const agentCommentId = rowId();
  const create = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `agent-create-${randomUUID()}`,
    actingUserId: actorA,
    batch: [
      {
        table: "email_thread_comments",
        op: "PUT",
        id: agentCommentId,
        data: {
          email_thread_id: threadId,
          body: "agent a note",
        },
      },
    ],
  });
  assert.deepEqual(create.skipped, []);
  const [created] = await db
    .select()
    .from(emailThreadComments)
    .where(eq(emailThreadComments.id, agentCommentId));
  assert.equal(created?.authorUserId, actorA);

  const editB = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `agent-b-edit-${randomUUID()}`,
    actingUserId: actorB,
    batch: [
      {
        table: "email_thread_comments",
        op: "PATCH",
        id: agentCommentId,
        data: { body: "stolen" },
      },
    ],
  });
  assert.ok(
    editB.skipped.some(
      (row) => row.reason === "EMAIL_THREAD_COMMENT_NOT_OWNED",
    ),
  );
});
