import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { and, eq, sql } from "drizzle-orm";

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
import {
  clearWorkspaceUpdatedListeners,
  subscribeWorkspaceUpdated,
  type WorkspaceUpdatedEvent,
} from "../lib/workspace-events.js";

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

test("OS-222 Firm chat: schema, pagination, proactive wake, search, push", async (context) => {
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

  const pushes: WorkspaceUpdatedEvent[] = [];
  subscribeWorkspaceUpdated(workspaceId, (event) => {
    pushes.push(event);
  });

  const globalThread = await json(app, "/api/v1/chat/firm/threads", ownerSecret, {
    method: "POST",
    body: JSON.stringify({ scope: "global", title: "Firm" }),
  });
  assert.equal(globalThread.status, 200);
  assert.equal(globalThread.body?.scope, "global");
  assert.equal(globalThread.body?.agentId, null);
  assert.equal(globalThread.body?.projectId, null);
  const globalId = String(globalThread.body?.id);

  const globalAgain = await json(app, "/api/v1/chat/firm/threads", ownerSecret, {
    method: "POST",
    body: JSON.stringify({ scope: "global" }),
  });
  assert.equal(globalAgain.status, 200);
  assert.equal(globalAgain.body?.id, globalId);

  const projectThread = await json(
    app,
    "/api/v1/chat/firm/threads",
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({ scope: "project", projectId }),
    },
  );
  assert.equal(projectThread.status, 200);
  assert.equal(projectThread.body?.scope, "project");
  assert.equal(projectThread.body?.projectId, projectId);
  const projectThreadId = String(projectThread.body?.id);

  const patched = await json(
    app,
    `/api/v1/chat/threads/${globalId}`,
    ownerSecret,
    {
      method: "PATCH",
      body: JSON.stringify({ claudeSessionId: "claude-session-1" }),
    },
  );
  assert.equal(patched.status, 200);
  assert.equal(patched.body?.claudeSessionId, "claude-session-1");

  const userPost = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "Can we ship the Firm chat search?",
        speakerKind: "user",
        cards: [{ type: "entity", kind: "task", entityId: "task-1" }],
      }),
    },
  );
  assert.equal(userPost.status, 201);
  const userMessage = userPost.body?.message as Record<string, unknown>;
  assert.equal(userMessage.speakerKind, "user");
  assert.equal(userMessage.source, "firm_chat");
  assert.ok(Array.isArray(userMessage.cards));

  const claudePost = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "Yes — search is on the global thread.",
        speakerKind: "claude",
      }),
    },
  );
  assert.equal(claudePost.status, 201);
  assert.equal(
    (claudePost.body?.message as Record<string, unknown>).speakerKind,
    "claude",
  );

  const proactiveDenied = await json(app, "/api/v1/chat/proactive", ownerSecret, {
    method: "POST",
    body: JSON.stringify({ body: "owner cannot wake" }),
  });
  assert.equal(proactiveDenied.status, 403);

  const proactive = await json(app, "/api/v1/chat/proactive", agentSecret, {
    method: "POST",
    body: JSON.stringify({ body: "Morning briefing is ready." }),
  });
  assert.equal(proactive.status, 201);
  const proactiveMessage = proactive.body?.message as Record<string, unknown>;
  assert.equal(proactiveMessage.speakerKind, "agent");
  assert.equal(proactiveMessage.source, "proactive_routine");
  assert.equal(proactiveMessage.authorContactId, contactId);
  assert.equal(proactiveMessage.readAt, null);
  assert.equal(
    (proactive.body?.thread as Record<string, unknown>).id,
    globalId,
  );

  assert.ok(
    pushes.some(
      (event) =>
        event.kind === "chat_thread_message" && event.entityId === globalId,
    ),
  );

  const listed = await json(
    app,
    "/api/v1/chat/firm/threads?scope=global&limit=1",
    ownerSecret,
  );
  assert.equal(listed.status, 200);
  const threads = listed.body?.threads as Array<Record<string, unknown>>;
  assert.equal(threads.length, 1);
  assert.equal(threads[0]?.unreadCount, 1);

  const firstPage = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages?limit=2`,
    ownerSecret,
  );
  assert.equal(firstPage.status, 200);
  const firstMessages = firstPage.body?.messages as unknown[];
  assert.equal(firstMessages.length, 2);
  assert.equal(firstPage.body?.has_more, true);
  assert.equal(typeof firstPage.body?.nextCursor, "string");

  const secondPage = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages?limit=2&cursor=${encodeURIComponent(String(firstPage.body?.nextCursor))}`,
    ownerSecret,
  );
  assert.equal(secondPage.status, 200);
  const secondMessages = secondPage.body?.messages as unknown[];
  assert.equal(secondMessages.length, 1);
  assert.equal(secondPage.body?.nextCursor, null);

  const marked = await json(
    app,
    `/api/v1/chat/threads/${globalId}/messages/read`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({ messageIds: [String(proactiveMessage.id)] }),
    },
  );
  assert.equal(marked.status, 200);
  assert.equal(marked.body?.updated, 1);
  assert.equal(marked.body?.unreadCount, 0);

  const search = await json(
    app,
    "/api/v1/chat/messages/search?q=Morning%20briefing",
    ownerSecret,
  );
  assert.equal(search.status, 200);
  const hits = search.body?.results as Array<Record<string, unknown>>;
  assert.ok(hits.some((hit) => hit.id === proactiveMessage.id));

  const merged = await json(
    app,
    "/api/v1/search?q=Firm%20chat%20search&type=chat",
    ownerSecret,
  );
  assert.equal(merged.status, 200);
  const mergedHits = merged.body?.results as Array<Record<string, unknown>>;
  assert.ok(mergedHits.some((hit) => hit.type === "chat"));

  const [stored] = await db
    .select()
    .from(chatThreadMessages)
    .where(
      and(
        eq(chatThreadMessages.workspaceId, workspaceId),
        eq(chatThreadMessages.id, String(proactiveMessage.id)),
      ),
    );
  assert.equal(stored?.source, "proactive_routine");
  assert.equal(stored?.recipientKind, "user");
  assert.ok(stored?.readAt);

  const toSander = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "Can you check the Firm chat filter?",
        speakerKind: "user",
        recipientKind: "webhook",
        recipientId: "webhook-sander",
        recipientName: "Sander",
      }),
    },
  );
  assert.equal(toSander.status, 201);
  const sanderUser = toSander.body?.message as Record<string, unknown>;
  assert.equal(sanderUser.recipientKind, "webhook");
  assert.equal(sanderUser.recipientId, "webhook-sander");
  assert.equal(sanderUser.recipientName, "Sander");

  const sanderReply = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "The filter is ready.",
        speakerKind: "claude",
        source: "grok_handoff",
        authorName: "Sander",
        recipientKind: "user",
      }),
    },
  );
  assert.equal(sanderReply.status, 201);
  assert.equal(
    (sanderReply.body?.message as Record<string, unknown>).readAt,
    null,
  );

  const toClaude = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "Ask Claude directly.",
        speakerKind: "user",
        recipientKind: "claude",
        recipientName: "Claude",
      }),
    },
  );
  assert.equal(toClaude.status, 201);
  const claudeUserId = String(
    (toClaude.body?.message as Record<string, unknown>).id,
  );

  const retagged = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages/${claudeUserId}`,
    ownerSecret,
    {
      method: "PATCH",
      body: JSON.stringify({
        recipientKind: "webhook",
        recipientId: "webhook-sander",
        recipientName: "Sander",
      }),
    },
  );
  assert.equal(retagged.status, 200);
  assert.equal(retagged.body?.recipientId, "webhook-sander");

  const sanderPage = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages?contextKind=webhook&contextId=webhook-sander&contextName=Sander`,
    ownerSecret,
  );
  assert.equal(sanderPage.status, 200);
  const sanderBodies = (
    sanderPage.body?.messages as Array<Record<string, unknown>>
  ).map((message) => message.body);
  assert.ok(sanderBodies.includes("Can you check the Firm chat filter?"));
  assert.ok(sanderBodies.includes("The filter is ready."));
  assert.ok(sanderBodies.includes("Ask Claude directly."));
  assert.equal(sanderBodies.includes("Yes — search is on the global thread."), false);

  const claudePage = await json(
    app,
    `/api/v1/chat/firm/threads/${globalId}/messages?contextKind=claude`,
    ownerSecret,
  );
  assert.equal(claudePage.status, 200);
  const claudeBodies = (
    claudePage.body?.messages as Array<Record<string, unknown>>
  ).map((message) => message.body);
  assert.ok(claudeBodies.includes("Yes — search is on the global thread."));
  assert.equal(claudeBodies.includes("The filter is ready."), false);
  assert.equal(claudeBodies.includes("Ask Claude directly."), false);

  const dmList = await json(app, "/api/v1/chat/threads", ownerSecret);
  assert.equal(dmList.status, 200);
  const dmThreads = dmList.body?.threads as unknown[];
  assert.equal(dmThreads.length, 0);

  assert.equal(projectThreadId.length > 0, true);
});
