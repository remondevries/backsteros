import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { and, eq, isNull } from "drizzle-orm";

import { AGENT_KEY_SCOPES } from "@backsteros/contracts";

import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  contacts,
  taskComments,
  tasks,
  users,
  workspaces,
} from "../db/schema.js";
import {
  agentActorUserIdForContact,
  contactAuthorUserId,
} from "../lib/acting-user.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { isLiveBacksterosDatabaseUrl } from "../services/document-search-live-url.js";

if (isLiveBacksterosDatabaseUrl(process.env.DATABASE_URL ?? "")) {
  throw new Error(
    "Refusing to run 0219 backfill integration against live database `backsteros`.",
  );
}

const rowId = () => randomUUID().replaceAll("-", "").slice(0, 21);

const migrationSql = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../../drizzle/0219_task_comment_author_user_backfill.sql",
  ),
  "utf8",
);

async function run0219Sql(): Promise<void> {
  const cleaned = migrationSql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const statements = cleaned
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  for (const statement of statements) {
    await sqlClient.unsafe(statement);
  }
}

test("OS-214 0219 SQL: Remon/agent/client/unauthored/soft-deleted + idempotent", async (context) => {
  // Owner id must NOT be `user-%` — 0219 skips test-owner prefixes on purpose.
  const remonUserId = rowId();
  const workspaceId = rowId();
  const remonContactId = rowId();
  const agentContactId = rowId();
  const clientContactId = rowId();
  const agentKeyId = rowId();
  const agentSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const remonEmail = `remon-${remonUserId}@example.test`;

  await db.insert(users).values({
    id: remonUserId,
    clerkId: `clerk-${remonUserId}`,
    email: remonEmail,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "os214-0219",
    slug: `os214-0219-${rowId()}`,
    ownerUserId: remonUserId,
  });

  await db.insert(contacts).values([
    {
      id: remonContactId,
      workspaceId,
      key: `RM${rowId().slice(0, 6)}`,
      name: "Remon",
      firstName: "Remon",
      lastName: "Owner",
      email: remonEmail,
    },
    {
      id: agentContactId,
      workspaceId,
      key: `AG${rowId().slice(0, 6)}`,
      name: "Judith Agent",
      firstName: "Judith",
      lastName: "Agent",
      email: `agent-${agentContactId}@example.test`,
    },
    {
      id: clientContactId,
      workspaceId,
      key: `CL${rowId().slice(0, 6)}`,
      name: "Brandon Small",
      firstName: "Brandon",
      lastName: "Small",
      email: `brandon-${clientContactId}@example.test`,
    },
  ]);

  await db.insert(apiKeys).values({
    id: agentKeyId,
    workspaceId,
    userId: remonUserId,
    name: "Judith Key",
    prefix: apiKeyLookupPrefix(agentSecret),
    keyHash: hashApiKey(agentSecret),
    scopes: [...AGENT_KEY_SCOPES],
    contactId: agentContactId,
  });

  const taskId = rowId();
  const now = new Date();
  await db.insert(tasks).values({
    id: taskId,
    workspaceId,
    number: 1,
    title: "0219 backfill",
    status: "inbox",
    priority: 0,
    createdAt: now,
    updatedAt: now,
  });

  const remonCommentId = rowId();
  const agentCommentId = rowId();
  const clientCommentId = rowId();
  const unauthoredId = rowId();
  const deletedId = rowId();
  const alreadyUserId = rowId();

  await db.insert(taskComments).values([
    {
      id: remonCommentId,
      workspaceId,
      taskId,
      body: "remon contact-only",
      authorUserId: null,
      authorContactId: remonContactId,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: agentCommentId,
      workspaceId,
      taskId,
      body: "agent contact",
      authorUserId: null,
      authorContactId: agentContactId,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: clientCommentId,
      workspaceId,
      taskId,
      body: "client contact",
      authorUserId: null,
      authorContactId: clientContactId,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: unauthoredId,
      workspaceId,
      taskId,
      body: "orphan",
      authorUserId: null,
      authorContactId: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: deletedId,
      workspaceId,
      taskId,
      body: "soft-deleted remon",
      authorUserId: null,
      authorContactId: remonContactId,
      createdAt: now,
      updatedAt: now,
      deletedAt: now,
    },
    {
      id: alreadyUserId,
      workspaceId,
      taskId,
      body: "already stamped",
      authorUserId: remonUserId,
      authorContactId: null,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const expectedAgentUser = agentActorUserIdForContact(agentContactId);
  const expectedClientUser = contactAuthorUserId(clientContactId);

  context.after(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, remonUserId));
    await db.delete(users).where(eq(users.id, expectedAgentUser));
    await db.delete(users).where(eq(users.id, expectedClientUser));
    await sqlClient.end();
  });

  await run0219Sql();

  const byId = async (id: string) => {
    const [row] = await db
      .select()
      .from(taskComments)
      .where(eq(taskComments.id, id));
    return row;
  };

  assert.equal((await byId(remonCommentId))?.authorUserId, remonUserId);
  assert.equal((await byId(deletedId))?.authorUserId, remonUserId);
  assert.equal((await byId(unauthoredId))?.authorUserId, remonUserId);
  assert.equal((await byId(agentCommentId))?.authorUserId, expectedAgentUser);
  assert.equal((await byId(clientCommentId))?.authorUserId, expectedClientUser);
  assert.equal((await byId(alreadyUserId))?.authorUserId, remonUserId);

  const [agentUser] = await db
    .select()
    .from(users)
    .where(eq(users.id, expectedAgentUser));
  const [clientUser] = await db
    .select()
    .from(users)
    .where(eq(users.id, expectedClientUser));
  assert.equal(agentUser?.role, "agent");
  assert.equal(clientUser?.role, "contact_author");
  assert.equal(clientUser?.clerkId, `contact:author:${clientContactId}`);

  await run0219Sql();
  assert.equal((await byId(clientCommentId))?.authorUserId, expectedClientUser);

  const [stillNull] = await db
    .select()
    .from(taskComments)
    .where(
      and(
        eq(taskComments.workspaceId, workspaceId),
        isNull(taskComments.authorUserId),
      ),
    )
    .limit(1);
  assert.equal(stillNull, undefined);
});
