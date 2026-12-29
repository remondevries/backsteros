import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { eq, sql } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  agents,
  apiKeys,
  chatThreadMessages,
  chatThreads,
  contacts,
  projects,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { clearWorkspaceUpdatedListeners } from "../lib/workspace-events.js";
import { deliverAgentChatWebhook } from "../services/agent-chat.js";
import { sweepFirmChatHandoffs } from "../services/firm-chat-handoffs.js";
import { firmChatHandoffs } from "../db/schema.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";
process.env.BACKSTEROS_SECRET_ENCRYPTION_KEY =
  process.env.BACKSTEROS_SECRET_ENCRYPTION_KEY?.trim() ||
  "os222-integration-encryption-key";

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

test("FIR-6 chat environments and durable handoffs", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const contactId = id("contact");
  const ownerSecret = newSecret();
  const ownerKeyId = id("owner-key");
  const agentSecret = newSecret();
  const agentKeyId = id("agent-key");
  const projectId = id("project");

  context.after(async () => {
    clearWorkspaceUpdatedListeners();
    await db
      .delete(chatThreadMessages)
      .where(eq(chatThreadMessages.workspaceId, workspaceId));
    await db.delete(chatThreads).where(eq(chatThreads.workspaceId, workspaceId));
    await db.delete(projects).where(eq(projects.workspaceId, workspaceId));
    await db.delete(agents).where(eq(agents.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(contacts).where(eq(contacts.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  const scopeColumn = await db.execute(sql`
    select column_name
    from information_schema.columns
    where table_name = 'chat_threads' and column_name = 'scope'
  `);
  assert.equal(scopeColumn.length, 1);

  const agentNullable = await db.execute(sql`
    select is_nullable
    from information_schema.columns
    where table_name = 'chat_threads' and column_name = 'agent_id'
  `);
  assert.equal(
    String((agentNullable[0] as { is_nullable?: string } | undefined)?.is_nullable),
    "YES",
  );

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `firm-chat-${randomUUID()}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Firm chat",
    slug: id("firm-chat"),
    ownerUserId: userId,
  });
  await db.insert(contacts).values({
    id: contactId,
    workspaceId,
    name: "Sander",
    firstName: "Sander",
    lastName: "",
    number: 1,
    key: id("sander"),
  });
  await db.insert(apiKeys).values({
    id: ownerKeyId,
    workspaceId,
    userId,
    name: "owner",
    prefix: apiKeyLookupPrefix(ownerSecret),
    keyHash: hashApiKey(ownerSecret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });
  await db.insert(apiKeys).values({
    id: agentKeyId,
    workspaceId,
    name: "Sander",
    prefix: apiKeyLookupPrefix(agentSecret),
    keyHash: hashApiKey(agentSecret),
    scopes: [...AGENT_API_KEY_SCOPES],
    contactId,
  });
  await db.insert(agents).values({
    id: id("agent"),
    workspaceId,
    contactId,
    apiKeyId: agentKeyId,
    name: "Sander",
    enabled: true,
  });
  await db.insert(projects).values({
    id: projectId,
    workspaceId,
    key: "FIR",
    name: "Firm",
    type: "codebase",
  });

  const dev = { "x-chat-environment": "dev" };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}, key = ownerSecret) =>
    json(app, path, key, { method: "POST", body: JSON.stringify(body), headers });
  const get = (path: string, headers: Record<string, string> = {}) =>
    json(app, path, ownerSecret, { headers });

  const prodThread = await post("/api/v1/chat/firm/threads", { scope: "global" });
  const devThread = await post("/api/v1/chat/firm/threads", { scope: "global" }, dev);
  assert.equal(prodThread.body?.environment, "production");
  assert.equal(devThread.body?.environment, "dev");
  const prodId = String(prodThread.body?.id);
  const devId = String(devThread.body?.id);
  assert.notEqual(prodId, devId);
  assert.equal((await post("/api/v1/chat/firm/threads", { scope: "global" }, dev)).body?.id, devId);
  const prodProject = await post("/api/v1/chat/firm/threads", { scope: "project", projectId });
  const devProject = await post("/api/v1/chat/firm/threads", { scope: "project", projectId }, dev);
  assert.equal(devProject.status, 200);
  assert.notEqual(prodProject.body?.id, devProject.body?.id);

  const ids = (r: { body: Record<string, unknown> | null }) =>
    (r.body?.threads as Array<{ id: string }>).map((t) => t.id).sort();
  assert.deepEqual(ids(await get("/api/v1/chat/firm/threads")), [prodId, String(prodProject.body?.id)].sort());
  assert.deepEqual(ids(await get("/api/v1/chat/firm/threads", dev)), [devId, String(devProject.body?.id)].sort());
  assert.equal((await get("/api/v1/chat/firm/threads?environment=nope")).status, 400);
  assert.equal((await get(`/api/v1/chat/firm/threads/${prodId}/messages`, dev)).status, 404);
  assert.equal((await get(`/api/v1/chat/threads/${prodId}`, dev)).status, 404);

  const wake = await post("/api/v1/chat/proactive", { body: "prod wake" }, {}, agentSecret);
  assert.equal((wake.body?.thread as { id: string }).id, prodId);
  const devWake = await post("/api/v1/chat/proactive", { body: "dev wake", environment: "dev" }, {}, agentSecret);
  assert.equal((devWake.body?.thread as { id: string }).id, devId);
  assert.equal((await post("/api/v1/chat/proactive", { body: "x", threadId: devId }, {}, agentSecret)).status, 409);

  const hits = async (headers: Record<string, string>) =>
    ((await get("/api/v1/chat/messages/search?q=wake", headers)).body?.results as Array<{ body: string }>).map((h) => h.body);
  assert.deepEqual(await hits({}), ["prod wake"]);
  assert.deepEqual(await hits(dev), ["dev wake"]);

  const open = async () => {
    const r = await post("/api/v1/chat/firm/handoffs", { threadId: devId, agentName: "Sander" }, dev);
    assert.equal(r.status, 201);
    return r.body as { id: string; replyUrl: string; replyToken: string; environment: string };
  };
  const reply = (h: { id: string; replyToken: string }, text: string) =>
    app.request(`/api/v1/chat/firm/handoffs/${h.id}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replyToken: h.replyToken, reply: text }),
    });
  assert.equal((await post("/api/v1/chat/firm/handoffs", { threadId: prodId, agentName: "Sander" }, dev)).status, 404);
  assert.equal((await post("/api/v1/chat/firm/handoffs", { agentName: "Sander" }, dev, agentSecret)).status, 403);

  const live = await open();
  assert.equal(live.environment, "dev");
  assert.ok(live.replyUrl.endsWith(`/api/v1/chat/firm/handoffs/${live.id}/reply`));
  assert.equal((await reply({ ...live, replyToken: "wrong" }, "no")).status, 404);
  const waiting = post(`/api/v1/chat/firm/handoffs/${live.id}/wait`, { waitMs: 5000 }, dev);
  assert.equal((await reply(live, "live answer")).status, 200);
  assert.deepEqual((await waiting).body, { state: "reply", text: "live answer", cards: [] });
  assert.equal((await reply(live, "again")).status, 404);

  const abandoned = await open();
  await post(`/api/v1/chat/firm/handoffs/${abandoned.id}/release`, {}, dev);
  assert.equal((await reply(abandoned, "late answer")).status, 200);

  const crashed = await open();
  assert.equal((await reply(crashed, "held answer")).status, 200);
  await db.update(firmChatHandoffs).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(firmChatHandoffs.id, crashed.id));
  assert.ok((await sweepFirmChatHandoffs()) >= 1);

  const closed = await open();
  await post(`/api/v1/chat/firm/handoffs/${closed.id}/release`, { close: true }, dev);
  assert.equal((await reply(closed, "nope")).status, 404);

  const bodies = ((await get(`/api/v1/chat/firm/threads/${devId}/messages`, dev)).body?.messages as Array<{ body: string; source: string }>)
    .filter((m) => m.source === "grok_handoff").map((m) => m.body);
  assert.deepEqual(bodies, ["late answer", "held answer"]);

  let sent: Record<string, unknown> = {};
  await deliverAgentChatWebhook(
    {
      event: "agent.chat.message",
      workspaceId,
      agentId: "a",
      agentName: "Sander",
      threadId: devId,
      replyUrl: "https://agent.backsteros.com/x",
      message: { id: "m", role: "user", text: "hi", createdAt: new Date().toISOString() },
      context: [],
      deliveryId: "d",
      timestamp: new Date().toISOString(),
    },
    { webhookUrl: "https://example.test/hook", webhookSecretCiphertext: null },
    {
      skipCloudForward: true,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        sent = JSON.parse(String(init?.body));
        return new Response("{}");
      }) as typeof fetch,
    },
  );
  assert.equal(sent.environment, "dev");
  assert.match(String(sent.instructions), /DEV TEST CHAT/);
});
