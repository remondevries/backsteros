import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { AddressInfo } from "node:net";
import test, { after } from "node:test";

import { eq } from "drizzle-orm";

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
import {
  reloadRemonSessionApiKeyIdsFromEnv,
  setRemonSessionApiKeyIdsForTests,
} from "../lib/acting-user.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { AGENT_CHAT_WEBHOOK_SECRET_HEADER } from "../lib/agent-chat-webhook.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";
process.env.BACKSTEROS_SECRET_ENCRYPTION_KEY =
  process.env.BACKSTEROS_SECRET_ENCRYPTION_KEY?.trim() ||
  "os150-integration-encryption-key";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const newSecret = (kind: "live" | "agent" = "live") =>
  kind === "agent"
    ? `sk_agent_${randomUUID().replaceAll("-", "")}`
    : `sk_live_${randomUUID().replaceAll("-", "")}`;

after(async () => {
  reloadRemonSessionApiKeyIdsFromEnv();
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

test("project chat room: routes to lead, auth, no-lead notice", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const leadContactId = id("lead-contact");
  const otherContactId = id("other-contact");
  const ownerSecret = newSecret("live");
  const ownerKeyId = id("owner-key");
  const leadAgentSecret = newSecret("agent");
  const leadAgentKeyId = id("lead-key");
  const otherAgentSecret = newSecret("agent");
  const otherAgentKeyId = id("other-key");
  const webhookPlain = `whsec_${randomUUID().replaceAll("-", "")}`;
  const projectId = id("project");

  let webhookHit: {
    headers: IncomingMessage["headers"];
    body: string;
  } | null = null;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      webhookHit = {
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const webhookUrl = `http://127.0.0.1:${port}/lead`;

  context.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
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

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `project-chat-${randomUUID()}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Project chat",
    slug: id("project-chat"),
    ownerUserId: userId,
  });
  await db.insert(contacts).values([
    {
      id: leadContactId,
      workspaceId,
      name: "Niels",
      firstName: "Niels",
      lastName: "",
      title: "Lead engineer",
      number: 1,
      key: id("niels"),
    },
    {
      id: otherContactId,
      workspaceId,
      name: "Sander",
      firstName: "Sander",
      lastName: "",
      number: 2,
      key: id("sander"),
    },
  ]);
  await db.insert(apiKeys).values([
    {
      id: ownerKeyId,
      workspaceId,
      userId,
      name: "owner",
      prefix: apiKeyLookupPrefix(ownerSecret),
      keyHash: hashApiKey(ownerSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
    },
    {
      id: leadAgentKeyId,
      workspaceId,
      name: "Niels",
      prefix: apiKeyLookupPrefix(leadAgentSecret),
      keyHash: hashApiKey(leadAgentSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId: leadContactId,
    },
    {
      id: otherAgentKeyId,
      workspaceId,
      name: "Sander",
      prefix: apiKeyLookupPrefix(otherAgentSecret),
      keyHash: hashApiKey(otherAgentSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId: otherContactId,
    },
  ]);
  setRemonSessionApiKeyIdsForTests([ownerKeyId]);

  const leadAgent = await json(app, "/api/v1/agents", ownerSecret, {
    method: "POST",
    body: JSON.stringify({
      name: "Niels",
      contactId: leadContactId,
      apiKeyId: leadAgentKeyId,
      role: "Lead",
      webhookUrl,
      webhookSecret: webhookPlain,
    }),
  });
  assert.equal(leadAgent.status, 201);
  const leadAgentId = String(leadAgent.body?.id);

  const otherAgent = await json(app, "/api/v1/agents", ownerSecret, {
    method: "POST",
    body: JSON.stringify({
      name: "Sander",
      contactId: otherContactId,
      apiKeyId: otherAgentKeyId,
      role: "Grok Bot",
      webhookUrl: `http://127.0.0.1:${port}/other`,
      webhookSecret: `whsec_other_${randomUUID().replaceAll("-", "")}`,
    }),
  });
  assert.equal(otherAgent.status, 201);
  const otherAgentId = String(otherAgent.body?.id);
  await db
    .update(agents)
    .set({ grokbotAgentId: "g-niels" })
    .where(eq(agents.id, leadAgentId));
  await db
    .update(agents)
    .set({ grokbotAgentId: "g-sander" })
    .where(eq(agents.id, otherAgentId));

  await db.insert(projects).values({
    id: projectId,
    workspaceId,
    key: "OS",
    name: "BacksterOS",
    type: "codebase",
    leadAgentContactId: leadContactId,
    channel: { uri: "grokbot://app/v1/agent?id=proj", name: "BacksterOS" },
    channelStatus: "active",
  });

  // Channel Connect finish: the lead agent stores the room's members.
  const roomUri =
    "grokbot://app/v1/agent?id=550e8400-e29b-41d4-a716-446655440000";
  const withMembers = await json(
    app,
    `/api/v1/projects/${projectId}`,
    leadAgentSecret,
    {
      method: "PATCH",
      body: JSON.stringify({
        channel: { uri: roomUri, name: "BacksterOS", members: ["g-niels", "g-sander"] },
        channelStatus: "active",
      }),
    },
  );
  assert.equal(withMembers.status, 200);
  assert.deepEqual(
    (withMembers.body?.channel as { members?: string[] }).members,
    ["g-niels", "g-sander"],
  );
  const renamed = await json(
    app,
    `/api/v1/projects/${projectId}`,
    leadAgentSecret,
    {
      method: "PATCH",
      body: JSON.stringify({ channel: { uri: roomUri, name: "Renamed" } }),
    },
  );
  assert.equal(renamed.status, 200);
  assert.deepEqual(
    (renamed.body?.channel as { name?: string; members?: string[] }),
    { uri: roomUri, name: "Renamed", members: ["g-niels", "g-sander"] },
  );
  const badMembers = await json(
    app,
    `/api/v1/projects/${projectId}`,
    leadAgentSecret,
    {
      method: "PATCH",
      body: JSON.stringify({
        channel: { uri: roomUri, members: ["not valid"] },
      }),
    },
  );
  assert.equal(badMembers.status, 400);

  // Team sync: owner asks the lead agent to re-report the room's members.
  webhookHit = null;
  const teamSync = await json(
    app,
    `/api/v1/projects/${projectId}/channel/members/sync`,
    ownerSecret,
    { method: "POST" },
  );
  assert.equal(teamSync.status, 200);
  assert.equal(teamSync.body?.ok, true);
  assert.ok(webhookHit);
  const syncPayload = JSON.parse(webhookHit.body) as {
    event: string;
    projectId: string;
    channel: { uri: string; members: string[] } | null;
    report: { reportUrl: string; method: string };
    owner: { userId: string; email: string | null; name: string | null } | null;
  };
  assert.equal(syncPayload.event, "project.channel.members.sync");
  assert.equal(syncPayload.projectId, projectId);
  assert.equal(syncPayload.channel?.uri, roomUri);
  assert.deepEqual(syncPayload.channel?.members, ["g-niels", "g-sander"]);
  assert.equal(syncPayload.report.method, "PATCH");
  assert.equal(
    syncPayload.report.reportUrl,
    `https://agent.backsteros.com/api/v1/projects/${projectId}`,
  );
  // Sync includes the workspace human owner so the lead can keep them in the room.
  assert.ok(syncPayload.owner?.userId);
  assert.equal(syncPayload.owner?.userId, userId);
  // Agents cannot trigger it; a project without a room cannot either.
  const agentSync = await json(
    app,
    `/api/v1/projects/${projectId}/channel/members/sync`,
    leadAgentSecret,
    { method: "POST" },
  );
  assert.equal(agentSync.status, 403);

  // Team invite: already in the room → no webhook.
  webhookHit = null;
  const alreadyInvite = await json(
    app,
    `/api/v1/projects/${projectId}/channel/members/invite`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({ contactId: otherContactId }),
    },
  );
  assert.equal(alreadyInvite.status, 200);
  assert.equal(alreadyInvite.body?.ok, true);
  assert.equal(alreadyInvite.body?.alreadyMember, true);
  assert.deepEqual(alreadyInvite.body?.members, ["g-niels", "g-sander"]);
  assert.equal(webhookHit, null);

  // Drop Sander from the room, then invite again → webhook with invitee.
  const onlyLead = await json(
    app,
    `/api/v1/projects/${projectId}`,
    leadAgentSecret,
    {
      method: "PATCH",
      body: JSON.stringify({
        channel: { uri: roomUri, members: ["g-niels"] },
      }),
    },
  );
  assert.equal(onlyLead.status, 200);
  webhookHit = null;
  const teamInvite = await json(
    app,
    `/api/v1/projects/${projectId}/channel/members/invite`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({ contactId: otherContactId }),
    },
  );
  assert.equal(teamInvite.status, 200);
  assert.equal(teamInvite.body?.ok, true);
  assert.equal(teamInvite.body?.pending, true);
  assert.equal(teamInvite.body?.alreadyMember, false);
  assert.ok(webhookHit);
  const invitePayload = JSON.parse(webhookHit.body) as {
    event: string;
    projectId: string;
    invitee: {
      contactId: string;
      grokbotAgentId: string;
      name: string | null;
    };
    channel: { uri: string; members: string[] };
    report: {
      method: string;
      body: { channel: { uri: string; members: string[] } };
    };
  };
  assert.equal(invitePayload.event, "project.channel.members.invite");
  assert.equal(invitePayload.projectId, projectId);
  assert.equal(invitePayload.invitee.contactId, otherContactId);
  assert.equal(invitePayload.invitee.grokbotAgentId, "g-sander");
  assert.deepEqual(invitePayload.channel.members, ["g-niels"]);
  assert.equal(invitePayload.report.method, "PATCH");
  assert.deepEqual(invitePayload.report.body.channel.members, [
    "g-niels",
    "g-sander",
  ]);
  const agentInvite = await json(
    app,
    `/api/v1/projects/${projectId}/channel/members/invite`,
    leadAgentSecret,
    {
      method: "POST",
      body: JSON.stringify({ contactId: otherContactId }),
    },
  );
  assert.equal(agentInvite.status, 403);
  // Restore both members so lead-transfer expectations below stay valid.
  const restoreMembers = await json(
    app,
    `/api/v1/projects/${projectId}`,
    leadAgentSecret,
    {
      method: "PATCH",
      body: JSON.stringify({
        channel: { uri: roomUri, members: ["g-niels", "g-sander"] },
      }),
    },
  );
  assert.equal(restoreMembers.status, 200);

  // Lead transfer: ask the current lead to hand the room to another agent.
  webhookHit = null;
  const transfer = await json(
    app,
    `/api/v1/projects/${projectId}/lead-agent/transfer`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({ leadAgentContactId: otherContactId }),
    },
  );
  assert.equal(transfer.status, 200);
  assert.equal(transfer.body?.ok, true);
  assert.equal(transfer.body?.pending, true);
  assert.equal(transfer.body?.leadAgentContactId, leadContactId);
  assert.equal(transfer.body?.nextLeadAgentContactId, otherContactId);
  assert.ok(webhookHit);
  const transferPayload = JSON.parse(webhookHit.body) as {
    event: string;
    leadAgentContactId: string;
    nextLead: { contactId: string; grokbotAgentId: string; name: string | null };
    report: {
      method: string;
      body: { leadAgentContactId: string; channel: { members: string[] } };
    };
  };
  assert.equal(transferPayload.event, "project.channel.lead.transfer");
  assert.equal(transferPayload.leadAgentContactId, leadContactId);
  assert.equal(transferPayload.nextLead.contactId, otherContactId);
  assert.equal(transferPayload.nextLead.grokbotAgentId, "g-sander");
  assert.equal(transferPayload.report.method, "PATCH");
  assert.equal(
    transferPayload.report.body.leadAgentContactId,
    otherContactId,
  );
  assert.ok(transferPayload.report.body.channel.members.includes("g-sander"));
  // Lead is unchanged until the current lead PATCHes.
  const stillLead = await json(
    app,
    `/api/v1/projects/${projectId}`,
    ownerSecret,
  );
  assert.equal(stillLead.body?.leadAgentContactId, leadContactId);
  const agentTransfer = await json(
    app,
    `/api/v1/projects/${projectId}/lead-agent/transfer`,
    leadAgentSecret,
    {
      method: "POST",
      body: JSON.stringify({ leadAgentContactId: otherContactId }),
    },
  );
  assert.equal(agentTransfer.status, 403);

  const open = await json(app, "/api/v1/chat/threads", ownerSecret, {
    method: "POST",
    body: JSON.stringify({ projectId }),
  });
  assert.equal(open.status, 200);
  assert.equal(open.body?.projectId, projectId);
  assert.equal(open.body?.agentId, leadAgentId);
  const threadId = String(open.body?.id);

  const reopen = await json(app, "/api/v1/chat/threads", ownerSecret, {
    method: "POST",
    body: JSON.stringify({ projectId }),
  });
  assert.equal(reopen.status, 200);
  assert.equal(reopen.body?.id, threadId);

  webhookHit = null;
  const sent = await json(
    app,
    `/api/v1/chat/threads/${threadId}/messages`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({ body: "ship the project room" }),
    },
  );
  assert.equal(sent.status, 201);
  assert.equal(sent.body?.thinking, true);
  assert.equal(sent.body?.webhookError, null);
  assert.ok(webhookHit);
  assert.equal(
    webhookHit.headers[AGENT_CHAT_WEBHOOK_SECRET_HEADER],
    webhookPlain,
  );
  const payload = JSON.parse(webhookHit.body) as {
    event: string;
    agentId: string;
    threadId: string;
    project?: {
      id: string;
      key: string;
      name: string;
      channel: { uri: string; name?: string | null } | null;
    };
  };
  assert.equal(payload.event, "agent.chat.message");
  assert.equal(payload.agentId, leadAgentId);
  assert.equal(payload.threadId, threadId);
  assert.equal(payload.project?.id, projectId);
  assert.equal(payload.project?.key, "OS");
  assert.equal(payload.project?.name, "BacksterOS");
  assert.equal(payload.project?.channel?.uri, roomUri);

  const otherReply = await json(
    app,
    `/api/v1/chat/threads/${threadId}/messages`,
    otherAgentSecret,
    {
      method: "POST",
      body: JSON.stringify({ body: "wrong agent" }),
    },
  );
  assert.equal(otherReply.status, 403);

  const otherStatus = await json(
    app,
    `/api/v1/chat/threads/${threadId}/status`,
    otherAgentSecret,
    {
      method: "POST",
      body: JSON.stringify({ state: "working", label: "Nope" }),
    },
  );
  assert.equal(otherStatus.status, 403);

  const leadStatus = await json(
    app,
    `/api/v1/chat/threads/${threadId}/status`,
    leadAgentSecret,
    {
      method: "POST",
      body: JSON.stringify({ state: "working", label: "On it" }),
    },
  );
  assert.equal(leadStatus.status, 200);
  assert.equal(leadStatus.body?.state, "working");

  const leadReply = await json(
    app,
    `/api/v1/chat/threads/${threadId}/messages`,
    leadAgentSecret,
    {
      method: "POST",
      body: JSON.stringify({ body: "Working in the project room." }),
    },
  );
  assert.equal(leadReply.status, 201);
  assert.equal(
    (leadReply.body?.message as { role?: string } | undefined)?.role,
    "assistant",
  );

  // Clear lead → system notice instead of silent webhook miss.
  await db
    .update(projects)
    .set({ leadAgentContactId: null })
    .where(eq(projects.id, projectId));

  const noLead = await json(
    app,
    `/api/v1/chat/threads/${threadId}/messages`,
    ownerSecret,
    {
      method: "POST",
      body: JSON.stringify({ body: "anyone there?" }),
    },
  );
  assert.equal(noLead.status, 201);
  assert.equal(noLead.body?.thinking, false);
  assert.match(String(noLead.body?.webhookError ?? ""), /No lead agent/i);

  const thread = await json(
    app,
    `/api/v1/chat/threads/${threadId}`,
    ownerSecret,
  );
  assert.equal(thread.status, 200);
  const messages =
    (thread.body?.messages as Array<{ role: string; body: string }>) ?? [];
  const system = messages.filter((message) => message.role === "system");
  assert.ok(system.some((message) => /No lead agent/i.test(message.body)));
});
