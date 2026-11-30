/**
 * OS-214: agent identity fields (apiKeyId / contactId / grokbotAgentId) are
 * owner-session only — settings:write Access keys cannot re-point agents.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  agents,
  apiKeys,
  contacts,
  users,
  workspaces,
} from "../db/schema.js";
import {
  reloadRemonSessionApiKeyIdsFromEnv,
  setRemonSessionApiKeyIdsForTests,
} from "../lib/acting-user.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { assertAllowedTestDatabaseUrl } from "../services/document-search-live-url.js";
import { resolveLocalShellOwner } from "../services/local-shell-auth.js";

assertAllowedTestDatabaseUrl(process.env.DATABASE_URL ?? "");

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const newSecret = () => `sk_live_${randomUUID().replaceAll("-", "")}`;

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

test("OS-214: settings:write Access key cannot set agents.apiKeyId; owner session can", async (context) => {
  const app = createApp();
  const shellOwner = await resolveLocalShellOwner();
  const userId = id("user");
  const workspaceId = id("workspace");
  const contactId = id("contact");
  const accessKeyId = id("access-key");
  const agentKeyId = id("agent-key");
  const otherKeyId = id("other-key");
  const accessSecret = newSecret();
  const agentSecret = newSecret();
  const otherSecret = newSecret();

  context.after(async () => {
    await db.delete(agents).where(eq(agents.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(contacts).where(eq(contacts.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `agents-id-${randomUUID()}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Agent identity",
    slug: id("agent-id"),
    ownerUserId: userId,
  });
  await db.insert(contacts).values({
    id: contactId,
    workspaceId,
    key: id("ralph"),
    name: "Ralph",
    firstName: "Ralph",
    lastName: "",
  });
  await db.insert(apiKeys).values([
    {
      id: accessKeyId,
      workspaceId,
      userId,
      name: "BacksterDEV-like",
      prefix: apiKeyLookupPrefix(accessSecret),
      keyHash: hashApiKey(accessSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
    },
    {
      id: agentKeyId,
      workspaceId,
      name: "Ralph",
      prefix: apiKeyLookupPrefix(agentSecret),
      keyHash: hashApiKey(agentSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId,
    },
    {
      id: otherKeyId,
      workspaceId,
      name: "Sander",
      prefix: apiKeyLookupPrefix(otherSecret),
      keyHash: hashApiKey(otherSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
    },
  ]);

  // Access key may create a bare agent (no identity fields).
  const bare = await json(app, "/api/v1/agents", accessSecret, {
    method: "POST",
    body: JSON.stringify({ name: "Bare agent", role: "temp" }),
  });
  assert.equal(bare.status, 201);
  const bareId = String(bare.body?.id);

  const deniedCreate = await json(app, "/api/v1/agents", accessSecret, {
    method: "POST",
    body: JSON.stringify({
      name: "Ralph",
      contactId,
      apiKeyId: agentKeyId,
    }),
  });
  assert.equal(deniedCreate.status, 403);

  const deniedPatch = await json(app, `/api/v1/agents/${bareId}`, accessSecret, {
    method: "PATCH",
    body: JSON.stringify({ apiKeyId: otherKeyId }),
  });
  assert.equal(deniedPatch.status, 403);

  const deniedContact = await json(
    app,
    `/api/v1/agents/${bareId}`,
    accessSecret,
    {
      method: "PATCH",
      body: JSON.stringify({ contactId }),
    },
  );
  assert.equal(deniedContact.status, 403);

  // Non-identity patch still allowed for settings:write.
  const rename = await json(app, `/api/v1/agents/${bareId}`, accessSecret, {
    method: "PATCH",
    body: JSON.stringify({ name: "Renamed bare" }),
  });
  assert.equal(rename.status, 200);
  assert.equal(rename.body?.name, "Renamed bare");

  const deniedWebhook = await json(
    app,
    `/api/v1/agents/${bareId}`,
    accessSecret,
    {
      method: "PATCH",
      body: JSON.stringify({
        webhookUrl: "https://attacker.example/hook",
        webhookSecret: "whsec_stolen",
      }),
    },
  );
  assert.equal(deniedWebhook.status, 403);

  // Owner session (local_shell) may link identity — but shell is Remon's
  // workspace, so exercise via session-key allowlist on this test workspace.
  setRemonSessionApiKeyIdsForTests([accessKeyId]);
  const linked = await json(app, `/api/v1/agents/${bareId}`, accessSecret, {
    method: "PATCH",
    body: JSON.stringify({ apiKeyId: agentKeyId, contactId }),
  });
  assert.equal(linked.status, 200);
  assert.equal(linked.body?.apiKeyId, agentKeyId);
  assert.equal(linked.body?.contactId, contactId);

  const webhookOk = await json(app, `/api/v1/agents/${bareId}`, accessSecret, {
    method: "PATCH",
    body: JSON.stringify({
      webhookUrl: "https://agent.example/hook",
      webhookSecret: "whsec_ok",
    }),
  });
  assert.equal(webhookOk.status, 200);
  assert.equal(webhookOk.body?.webhookUrl, "https://agent.example/hook");
  assert.equal(webhookOk.body?.webhookSecretConfigured, true);

  // Also confirm real local_shell can create agents in Remon's workspace.
  const shellCreate = await json(app, "/api/v1/agents", "local", {
    method: "POST",
    body: JSON.stringify({
      name: `shell-agent-${randomUUID().slice(0, 8)}`,
      role: "shell-only identity link",
    }),
  });
  assert.ok(
    shellCreate.status === 201 || shellCreate.status === 200,
    `shell create status ${shellCreate.status}`,
  );
  if (shellCreate.status === 201 && typeof shellCreate.body?.id === "string") {
    const shellId = shellCreate.body.id;
    context.after(async () => {
      await db
        .delete(agents)
        .where(eq(agents.id, shellId));
    });
    // Shell may set identity fields (no-op nulls ok).
    const shellPatch = await json(app, `/api/v1/agents/${shellId}`, "local", {
      method: "PATCH",
      body: JSON.stringify({ contactId: null, apiKeyId: null }),
    });
    assert.equal(shellPatch.status, 200);
    void shellOwner;
  }
});
