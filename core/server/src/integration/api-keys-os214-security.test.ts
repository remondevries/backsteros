/**
 * OS-214 security follow-up: cross-key secret read blocked; create/update
 * scopes must be a subset of the caller's scopes.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import { apiKeyAuditLogs, apiKeys } from "../db/schema.js";
import {
  reloadRemonSessionApiKeyIdsFromEnv,
  setRemonSessionApiKeyIdsForTests,
} from "../lib/acting-user.js";
import { encryptWebhookSecret } from "../lib/auto-review-webhook.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { resolveLocalShellOwner } from "../services/local-shell-auth.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const newSecret = () => `sk_access_${randomUUID().replaceAll("-", "")}`;

after(async () => {
  await sqlClient.end();
});

test("OS-214: admin API key cannot read Firm/Macbook secrets; owner session can", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const previousRole = process.env.CORE_REPLICATION_ROLE;
  delete process.env.CORE_REPLICATION_ROLE;

  const firmId = id("firm");
  const macbookId = id("macbook");
  const adminId = id("admin");
  const firmSecret = newSecret();
  const macbookSecret = newSecret();
  const adminSecret = newSecret();
  setRemonSessionApiKeyIdsForTests([firmId, macbookId]);

  const minted: string[] = [firmId, macbookId, adminId];

  context.after(async () => {
    if (previousRole === undefined) delete process.env.CORE_REPLICATION_ROLE;
    else process.env.CORE_REPLICATION_ROLE = previousRole;
    reloadRemonSessionApiKeyIdsFromEnv();
    for (const keyId of minted) {
      await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.apiKeyId, keyId));
      await db.delete(apiKeys).where(eq(apiKeys.id, keyId));
    }
  });

  await db.insert(apiKeys).values([
    {
      id: firmId,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      name: "Firm",
      prefix: apiKeyLookupPrefix(firmSecret),
      keyHash: hashApiKey(firmSecret),
      secretCiphertext: encryptWebhookSecret(firmSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
    },
    {
      id: macbookId,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      name: "Macbook",
      prefix: apiKeyLookupPrefix(macbookSecret),
      keyHash: hashApiKey(macbookSecret),
      secretCiphertext: encryptWebhookSecret(macbookSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
    },
    {
      id: adminId,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      name: "BacksterDEV-like",
      prefix: apiKeyLookupPrefix(adminSecret),
      keyHash: hashApiKey(adminSecret),
      secretCiphertext: encryptWebhookSecret(adminSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
    },
  ]);

  const adminAuth = { authorization: `Bearer ${adminSecret}` };
  for (const keyId of [firmId, macbookId]) {
    const reveal = await app.request(
      `/api/v1/api-keys/${encodeURIComponent(keyId)}/secret`,
      { headers: adminAuth },
    );
    assert.equal(reveal.status, 403, `admin reveal ${keyId}`);
    const rotate = await app.request(
      `/api/v1/api-keys/${encodeURIComponent(keyId)}/rotate`,
      { method: "POST", headers: adminAuth },
    );
    assert.equal(rotate.status, 403, `admin rotate ${keyId}`);
  }

  const shell = { authorization: "Bearer local" };
  for (const [keyId, expected] of [
    [firmId, firmSecret],
    [macbookId, macbookSecret],
  ] as const) {
    const reveal = await app.request(
      `/api/v1/api-keys/${encodeURIComponent(keyId)}/secret`,
      { headers: shell },
    );
    assert.equal(reveal.status, 200, `shell reveal ${keyId}`);
    const body = (await reveal.json()) as { secret: string };
    assert.equal(body.secret, expected);
  }
});

test("OS-214: create/update cannot escalate scopes beyond caller", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const previousRole = process.env.CORE_REPLICATION_ROLE;
  delete process.env.CORE_REPLICATION_ROLE;

  const adminId = id("admin");
  const narrowId = id("narrow");
  const adminSecret = newSecret();
  const narrowSecret = newSecret();
  const minted: string[] = [adminId, narrowId];

  context.after(async () => {
    if (previousRole === undefined) delete process.env.CORE_REPLICATION_ROLE;
    else process.env.CORE_REPLICATION_ROLE = previousRole;
    for (const keyId of minted) {
      await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.apiKeyId, keyId));
      await db.delete(apiKeys).where(eq(apiKeys.id, keyId));
    }
  });

  await db.insert(apiKeys).values([
    {
      id: adminId,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      name: "scope-admin",
      prefix: apiKeyLookupPrefix(adminSecret),
      keyHash: hashApiKey(adminSecret),
      secretCiphertext: encryptWebhookSecret(adminSecret),
      scopes: ["tasks:write", "tasks:read", "settings:write"],
    },
    {
      id: narrowId,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      name: "narrow-target",
      prefix: apiKeyLookupPrefix(narrowSecret),
      keyHash: hashApiKey(narrowSecret),
      secretCiphertext: encryptWebhookSecret(narrowSecret),
      scopes: ["tasks:write", "tasks:read", "settings:write"],
    },
  ]);

  const auth = {
    authorization: `Bearer ${adminSecret}`,
    "content-type": "application/json",
  };

  const escalateCreate = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: `escalate-${randomUUID().slice(0, 8)}`,
      kind: "access",
      scopes: ["tasks:write", "contacts:write", "settings:write"],
    }),
  });
  assert.equal(escalateCreate.status, 403);
  const escalateBody = (await escalateCreate.json()) as { error?: string };
  assert.match(escalateBody.error ?? "", /SCOPE_ESCALATION/);

  const equalCreate = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: `equal-${randomUUID().slice(0, 8)}`,
      kind: "access",
      scopes: ["tasks:write", "tasks:read", "settings:write"],
    }),
  });
  assert.equal(equalCreate.status, 201, await equalCreate.clone().text());
  const equalBody = (await equalCreate.json()) as { apiKey: { id: string } };
  minted.push(equalBody.apiKey.id);

  const lesserCreate = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: `lesser-${randomUUID().slice(0, 8)}`,
      kind: "access",
      scopes: ["tasks:read", "settings:write"],
    }),
  });
  assert.equal(lesserCreate.status, 201, await lesserCreate.clone().text());
  const lesserBody = (await lesserCreate.json()) as { apiKey: { id: string } };
  minted.push(lesserBody.apiKey.id);

  // A full Access key may narrow another key's scopes (still never widen).
  const crossNarrow = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(narrowId)}`,
    {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ scopes: ["tasks:read", "settings:write"] }),
    },
  );
  assert.equal(crossNarrow.status, 200, await crossNarrow.clone().text());

  // Self escalate denied; self narrow allowed.
  const escalateUpdate = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(narrowId)}`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${narrowSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        scopes: ["tasks:write", "tasks:read", "contacts:write", "settings:write"],
      }),
    },
  );
  assert.equal(escalateUpdate.status, 403);
  const escalateUpdateBody = (await escalateUpdate.json()) as { error?: string };
  assert.match(escalateUpdateBody.error ?? "", /SCOPE_/);

  const narrowUpdate = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(narrowId)}`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${narrowSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["tasks:read", "settings:write"] }),
    },
  );
  assert.equal(narrowUpdate.status, 200, await narrowUpdate.clone().text());
  const narrowed = (await narrowUpdate.json()) as { scopes: string[] };
  assert.deepEqual(
    [...narrowed.scopes].sort(),
    ["settings:write", "tasks:read"].sort(),
  );
});

test("OS-214: cloud-only reveal by a full Access key is a local 404, never forwarded", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const previous = {
    role: process.env.CORE_REPLICATION_ROLE,
    peer: process.env.CORE_REPLICATION_PEER_URL,
    secret: process.env.CORE_REPLICATION_SECRET,
    admin: process.env.CORE_KEY_ADMIN_SECRET,
  };
  const ADMIN = "os214-failclosed-admin-secret-32b!";
  const REPL = "os214-failclosed-repl-secret-32b!!";
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  process.env.CORE_REPLICATION_ROLE = "local";
  process.env.CORE_REPLICATION_PEER_URL = "http://cloud.test:8788";
  process.env.CORE_REPLICATION_SECRET = REPL;
  process.env.CORE_KEY_ADMIN_SECRET = ADMIN;

  const adminId = id("admin");
  const adminSecret = newSecret();
  const cloudOnlyId = id("cloud-only");

  context.after(async () => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of [
      ["CORE_REPLICATION_ROLE", previous.role],
      ["CORE_REPLICATION_PEER_URL", previous.peer],
      ["CORE_REPLICATION_SECRET", previous.secret],
      ["CORE_KEY_ADMIN_SECRET", previous.admin],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.apiKeyId, adminId));
    await db.delete(apiKeys).where(eq(apiKeys.id, adminId));
  });

  await db.insert(apiKeys).values({
    id: adminId,
    workspaceId: owner.workspaceId,
    userId: owner.userId,
    name: "BacksterDEV-like",
    prefix: apiKeyLookupPrefix(adminSecret),
    keyHash: hashApiKey(adminSecret),
    secretCiphertext: encryptWebhookSecret(adminSecret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });

  const forwardedActorKinds: Array<string | null> = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    fetchCalls += 1;
    forwardedActorKinds.push(
      new Headers(init?.headers).get("x-backsteros-key-admin-actor-kind"),
    );
    return new Response(JSON.stringify({ error: "cloud unavailable" }), {
      status: 500,
    });
  }) as typeof fetch;

  const auth = { authorization: `Bearer ${adminSecret}` };
  const reveal = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(cloudOnlyId)}/secret`,
    { headers: auth },
  );
  // Reveal reads this core only: the key is not here.
  assert.equal(reveal.status, 404);
  assert.equal(fetchCalls, 0, "reveal never forwards");
  const rotate = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(cloudOnlyId)}/rotate`,
    { method: "POST", headers: auth },
  );
  // Rotate goes to the cloud as the real API-key caller (the cloud re-checks
  // its contact and expiry); never as the owner shell.
  assert.equal(fetchCalls, 1);
  assert.deepEqual(forwardedActorKinds, ["api_key"]);
  assert.equal(rotate.status, 500);
});

test("OS-214: Access keys may bind agent contacts, never Remon's own contact", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const previousRole = process.env.CORE_REPLICATION_ROLE;
  delete process.env.CORE_REPLICATION_ROLE;

  const { contacts } = await import("../db/schema.js");
  const adminId = id("admin");
  const agentContactId = id("agent-contact");
  const remonContactId = id("remon-contact");
  const adminSecret = newSecret();
  const minted = [adminId, agentContactId, remonContactId];

  context.after(async () => {
    if (previousRole === undefined) delete process.env.CORE_REPLICATION_ROLE;
    else process.env.CORE_REPLICATION_ROLE = previousRole;
    await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.apiKeyId, adminId));
    await db.delete(apiKeys).where(eq(apiKeys.id, adminId));
    // Keys minted against the agent contact (Access-key and shell creates).
    await db.delete(apiKeys).where(eq(apiKeys.contactId, agentContactId));
    await db.delete(contacts).where(eq(contacts.id, agentContactId));
    await db.delete(contacts).where(eq(contacts.id, remonContactId));
  });

  const { users } = await import("../db/schema.js");
  const [ownerUser] = await db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, owner.userId))
    .limit(1);

  await db.insert(contacts).values([
    {
      id: agentContactId,
      workspaceId: owner.workspaceId,
      key: id("c"),
      name: "Judith",
      firstName: "Judith",
      lastName: "",
    },
    {
      id: remonContactId,
      workspaceId: owner.workspaceId,
      key: id("c"),
      name: "Remon",
      firstName: "Remon",
      lastName: "",
      email: ownerUser?.email ?? `remon-${randomUUID()}@example.test`,
    },
  ]);
  await db.insert(apiKeys).values({
    id: adminId,
    workspaceId: owner.workspaceId,
    userId: owner.userId,
    name: "FoodOS-like",
    prefix: apiKeyLookupPrefix(adminSecret),
    keyHash: hashApiKey(adminSecret),
    secretCiphertext: encryptWebhookSecret(adminSecret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });

  const auth = {
    authorization: `Bearer ${adminSecret}`,
    "content-type": "application/json",
  };
  // Remon's own contact: owner sessions only (would let the key act as Remon).
  const createRemon = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: `bind-${randomUUID().slice(0, 8)}`,
      kind: "agent",
      contactId: remonContactId,
      scopes: ["tasks:write", "chat:write"],
    }),
  });
  assert.equal(createRemon.status, 403, "create bind Remon");
  const patchRemon = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(adminId)}`,
    {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ contactId: remonContactId }),
    },
  );
  assert.equal(patchRemon.status, 403, "patch bind Remon");

  // An ordinary agent contact: a full Access key may bind it.
  const createAgent = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: `bind-${randomUUID().slice(0, 8)}`,
      kind: "agent",
      contactId: agentContactId,
      scopes: ["tasks:write", "chat:write"],
    }),
  });
  assert.equal(createAgent.status, 201, await createAgent.clone().text());
  minted.push(((await createAgent.json()) as { apiKey: { id: string } }).apiKey.id);

  const shellCreate = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: {
      authorization: "Bearer local",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: `shell-agent-${randomUUID().slice(0, 8)}`,
      kind: "agent",
      contactId: agentContactId,
      scopes: ["tasks:write", "chat:write"],
    }),
  });
  assert.equal(shellCreate.status, 201, await shellCreate.clone().text());
  const shellBody = (await shellCreate.json()) as { apiKey: { id: string } };
  minted.push(shellBody.apiKey.id);
  context.after(async () => {
    await db.delete(apiKeys).where(eq(apiKeys.id, shellBody.apiKey.id));
  });
});
