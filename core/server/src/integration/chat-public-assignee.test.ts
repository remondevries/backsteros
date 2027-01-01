import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  chatConversations,
  contacts,
  users,
  workspaceIntegrationSecrets,
  workspaces,
} from "../db/schema.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const INBOX = "inboxIdentifier0000000001";

after(async () => {
  await sqlClient.end();
});

test("public chat assignee: real query, login exemption and ownership", async (context) => {
  const userId = id("user");
  const workspaceId = id("workspace");
  const contactId = id("contact");
  const conversationId = id("conversation");
  const contactKey = randomUUID();
  const number = 900_000_000 + Math.floor(Math.random() * 1_000_000);

  // Chatwoot double: only this key owns the conversation.
  const chatwoot = createServer((req, res) => {
    const owned =
      req.url ===
      `/public/api/v1/inboxes/${INBOX}/contacts/${contactKey}/conversations/${number}`;
    res.writeHead(owned ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(owned ? { id: number, inbox_id: 3 } : {}));
  });
  await new Promise<void>((resolve) => chatwoot.listen(0, "127.0.0.1", resolve));
  const { port } = chatwoot.address() as AddressInfo;

  context.after(async () => {
    chatwoot.close();
    await db.delete(chatConversations).where(eq(chatConversations.workspaceId, workspaceId));
    await db.delete(contacts).where(eq(contacts.workspaceId, workspaceId));
    await db
      .delete(workspaceIntegrationSecrets)
      .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({ id: userId, clerkId: id("clerk"), email: `${userId}@example.test` });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Chat assignee",
    slug: workspaceId,
    ownerUserId: userId,
  });
  await db.insert(workspaceIntegrationSecrets).values({
    workspaceId,
    chatwootBaseUrl: `http://127.0.0.1:${port}`,
  });
  await db.insert(contacts).values({
    id: contactId,
    workspaceId,
    key: contactId,
    name: "Alex Doe",
    firstName: "Alex",
    lastName: "Doe",
    email: "private@example.test",
  });
  await db.insert(chatConversations).values({
    id: conversationId,
    workspaceId,
    externalId: String(number),
    inboxId: "3",
  });

  const app = createApp();
  const ask = async (key: string) => {
    const res = await app.request("/api/v1/public/chat/assignee", {
      method: "POST",
      headers: { Origin: "https://lemo-design.com" },
      body: JSON.stringify({ inbox: INBOX, contactKey: key, conversationId: number }),
    });
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), body: await res.json() };
  };
  const assign = (values: { assigneeId: string | null }) =>
    db.update(chatConversations).set(values).where(eq(chatConversations.id, conversationId));

  assert.deepEqual(await ask(contactKey), { status: 200, cors: "*", body: { assignee: null } });

  await assign({ assigneeId: contactId });
  assert.deepEqual((await ask(contactKey)).body, {
    assignee: { name: "Alex Doe", avatarPath: null },
  });
  assert.equal((await ask(randomUUID())).status, 404);

  await db.update(contacts).set({ deletedAt: new Date() }).where(eq(contacts.id, contactId));
  assert.deepEqual((await ask(contactKey)).body, { assignee: null });

  // The exemption covers only the visitor routes.
  assert.equal((await app.request("/api/v1/chat/conversations")).status, 401);
});
