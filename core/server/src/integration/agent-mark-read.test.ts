import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { eq } from "drizzle-orm";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  chatThreadMessages,
  agents,
  chatThreads,
  contacts,
  mentions,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";
process.env.BACKSTEROS_SECRET_ENCRYPTION_KEY =
  process.env.BACKSTEROS_SECRET_ENCRYPTION_KEY?.trim() ||
  "os242-integration-encryption-key";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const newSecret = () => `sk_live_${randomUUID().replaceAll("-", "")}`;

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

test("OS-242 agent persona keys can mark Firm chat messages and mentions read", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const contactId = id("contact");
  const ownerSecret = newSecret();
  const agentSecret = newSecret();
  const noScopeSecret = newSecret();
  const noTaskWriteSecret = newSecret();

  context.after(async () => {
    await db.delete(mentions).where(eq(mentions.workspaceId, workspaceId));
    await db
      .delete(chatThreadMessages)
      .where(eq(chatThreadMessages.workspaceId, workspaceId));
    await db.delete(chatThreads).where(eq(chatThreads.workspaceId, workspaceId));
    await db.delete(agents).where(eq(agents.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(contacts).where(eq(contacts.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `agent-mark-read-${randomUUID()}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Agent mark read",
    slug: id("agent-mark-read"),
    ownerUserId: userId,
  });
  await db.insert(contacts).values({
    id: contactId,
    workspaceId,
    name: "Judith",
    firstName: "Judith",
    lastName: "",
    number: 1,
    key: id("judith"),
  });
  const agentKeyId = id("agent-key");
  const key = (
    name: string,
    secret: string,
    scopes: string[],
    persona: boolean,
  ) => ({
    id: id("key"),
    workspaceId,
    userId,
    name,
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes,
    ...(persona ? { contactId } : {}),
  });
  await db.insert(apiKeys).values([
    key("owner", ownerSecret, ["chat:read", "chat:write", "tasks:read", "tasks:write"], false),
    {
      ...key("agent", agentSecret, ["chat:read", "tasks:read", "tasks:write"], true),
      id: agentKeyId,
    },
    key("agent-no-chat", noScopeSecret, ["tasks:read"], true),
    key("agent-no-task-write", noTaskWriteSecret, ["chat:read", "tasks:read"], true),
  ]);

  await db.insert(agents).values({
    id: id("agent"),
    workspaceId,
    contactId,
    apiKeyId: agentKeyId,
    name: "Judith",
    enabled: true,
  });

  const thread = await json(app, "/api/v1/chat/firm/threads", ownerSecret, {
    method: "POST",
    body: JSON.stringify({ scope: "global", title: "Firm" }),
  });
  assert.equal(thread.status, 200);
  const threadId = String(thread.body?.id);

  const unreadIds: string[] = [];
  for (const body of ["First briefing", "Second briefing", "Third briefing"]) {
    const posted = await json(app, "/api/v1/chat/proactive", agentSecret, {
      method: "POST",
      body: JSON.stringify({ body }),
    });
    assert.equal(posted.status, 201);
    unreadIds.push(String((posted.body?.message as Record<string, unknown>).id));
  }

  const listedUnread = async () => {
    const listed = await json(
      app,
      "/api/v1/chat/firm/threads?scope=global&limit=1",
      ownerSecret,
    );
    assert.equal(listed.status, 200);
    const threads = listed.body?.threads as Array<Record<string, unknown>>;
    return threads[0]?.unreadCount;
  };
  assert.equal(await listedUnread(), 3);

  const denied = await json(
    app,
    `/api/v1/chat/threads/${threadId}/messages/read`,
    noScopeSecret,
    { method: "POST", body: JSON.stringify({ messageIds: [unreadIds[0]] }) },
  );
  assert.equal(denied.status, 403);
  assert.equal(await listedUnread(), 3);

  const markedOne = await json(
    app,
    `/api/v1/chat/threads/${threadId}/messages/read`,
    agentSecret,
    { method: "POST", body: JSON.stringify({ messageIds: [unreadIds[0]] }) },
  );
  assert.equal(markedOne.status, 200);
  assert.equal(markedOne.body?.updated, 1);
  assert.equal(markedOne.body?.unreadCount, 2);
  assert.equal(await listedUnread(), 2);

  // No messageIds: marks the rest of the thread read.
  const markedRest = await json(
    app,
    `/api/v1/chat/threads/${threadId}/messages/read`,
    agentSecret,
    { method: "POST", body: JSON.stringify({}) },
  );
  assert.equal(markedRest.status, 200);
  assert.equal(markedRest.body?.updated, 2);
  assert.equal(markedRest.body?.unreadCount, 0);
  assert.equal(await listedUnread(), 0);

  const [row] = await db
    .select({ readAt: chatThreadMessages.readAt })
    .from(chatThreadMessages)
    .where(eq(chatThreadMessages.id, unreadIds[0]!));
  assert.ok(row?.readAt, "read state is the shared readAt the owner sees");

  const mentionId = id("mention");
  const mentionDeniedId = id("mention");
  await db.insert(mentions).values([
    {
      id: mentionId,
      workspaceId,
      userId,
      sourceType: "task",
      sourceId: id("task"),
      excerpt: "Please look",
    },
    {
      id: mentionDeniedId,
      workspaceId,
      userId,
      sourceType: "task",
      sourceId: id("task"),
      excerpt: "Please look too",
    },
  ]);

  const mentionDenied = await json(
    app,
    `/api/v1/mentions/${mentionDeniedId}/read`,
    noTaskWriteSecret,
    { method: "POST" },
  );
  assert.equal(mentionDenied.status, 403);

  const mentionRead = await json(
    app,
    `/api/v1/mentions/${mentionId}/read`,
    agentSecret,
    { method: "POST" },
  );
  assert.equal(mentionRead.status, 200);
  assert.ok(mentionRead.body?.readAt);
});
