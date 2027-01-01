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
  chatMessages,
  contacts,
  users,
  workspaceIntegrationSecrets,
  workspaces,
} from "../db/schema.js";
import { applyReplicationRow } from "../services/core-replication/apply.js";
import { createChatMessage, upsertMessageFromChatwoot } from "../services/chat-service.js";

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
  const reply = `${number}1`;
  const chatwoot = createServer((req, res) => {
    if (req.method === "POST" && req.url?.endsWith(`/conversations/${number}/messages`)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: Number(reply),
          conversation_id: number,
          content: "hi",
          message_type: 1,
          created_at: Math.floor(Date.now() / 1000),
          sender: { name: "API account" },
        }),
      );
      return;
    }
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
    chatwootAccountId: "1",
    chatwootApiAccessToken: "token",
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

  assert.deepEqual(await ask(contactKey), { status: 200, cors: "*", body: { assignee: null, people: [], replies: {} } });

  await assign({ assigneeId: contactId });
  const assigned = (await ask(contactKey)).body as { assignee: unknown };
  assert.deepEqual(assigned.assignee, { name: "Alex Doe", avatarPath: null });
  assert.equal((await ask(randomUUID())).status, 404);

  // A personal photo alone is enough for a photo link, without exposing the id.
  process.env.AVATAR_URL_SIGNING_SECRET ??= "integration-secret";
  await db.update(contacts).set({ avatarStorageKey: "x" }).where(eq(contacts.id, contactId));
  const withPhoto = (await ask(contactKey)).body as { assignee: { avatarPath: string } };
  assert.match(withPhoto.assignee.avatarPath, /^\/api\/v1\/public\/chat\/assignee-photo\//);
  assert.ok(!withPhoto.assignee.avatarPath.includes(contactId));

  // Replies keep the person assigned when they were sent, also after a later sync.
  const summary = (id: string, isPrivate = false) => ({
    id,
    conversationId: String(number),
    content: "hi",
    contentType: "text",
    messageType: "outgoing" as const,
    private: isPrivate,
    senderName: "API account",
    createdAt: new Date().toISOString(),
  });
  const note = `${number}2`;
  const options = { senderContactId: contactId };
  await createChatMessage(workspaceId, conversationId, { content: "hi", private: false });
  await upsertMessageFromChatwoot(workspaceId, conversationId, summary(reply));
  await upsertMessageFromChatwoot(workspaceId, conversationId, summary(note, true), options);
  await assign({ assigneeId: null });
  const afterwards = (await ask(contactKey)).body as Record<string, unknown>;
  assert.equal(afterwards.assignee, null);
  assert.deepEqual(afterwards.replies, { [reply]: 0 });
  await assign({ assigneeId: contactId });

  // The other core stores the same reply from the webhook, without a sender.
  const stored = () =>
    db.select().from(chatMessages).where(eq(chatMessages.externalId, reply)).then((rows) => rows[0]!);
  const peerRow = async (sender: string | null, updatedAt: Date, content: string) => {
    const row = await stored();
    return applyReplicationRow("chat_messages", {
      id: row.id,
      workspace_id: workspaceId,
      conversation_id: conversationId,
      external_id: reply,
      direction: "outgoing",
      content,
      private: false,
      sender_contact_id: sender,
      created_at: row.createdAt.toISOString(),
      updated_at: updatedAt.toISOString(),
    });
  };
  const later = new Date(Date.now() + 60_000);
  assert.equal(await peerRow(null, later, "newer"), "applied");
  assert.equal((await stored()).content, "newer");
  assert.equal((await stored()).senderContactId, contactId);
  // And the reverse: our row is newer but has no sender yet.
  await db.update(chatMessages).set({ senderContactId: null }).where(eq(chatMessages.externalId, reply));
  await peerRow(contactId, new Date(Date.now() - 60_000), "older");
  assert.equal((await stored()).content, "newer");
  assert.equal((await stored()).senderContactId, contactId);

  await db.update(contacts).set({ deletedAt: new Date() }).where(eq(contacts.id, contactId));
  assert.deepEqual((await ask(contactKey)).body, { assignee: null, people: [], replies: {} });

  // The exemption covers only the visitor routes.
  assert.equal((await app.request("/api/v1/chat/conversations")).status, 401);
});
