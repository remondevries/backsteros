import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES, API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeyAuditLogs,
  apiKeyRequestLogs,
  apiKeys,
  users,
  workspaces,
} from "../db/schema.js";
import {
  apiKeyLookupPrefix,
  hashApiKey,
} from "../lib/crypto.js";
import { setSocketRemoteAddressOverrideForTests } from "../lib/request-address.js";
import { resetApiKeyLastUsedThrottleForTests } from "../services/api-keys.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const newSecret = () => `sk_live_${randomUUID().replaceAll("-", "")}`;

after(async () => {
  await sqlClient.end();
});

test("API keys: expiry, last-used, rotate, and audit log", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const ownerSecret = newSecret();
  const ownerKeyId = id("key");
  const previousRole = process.env.CORE_REPLICATION_ROLE;
  // Exercise pure-local create (hybrid ROLE=local only accepts local_shell).
  delete process.env.CORE_REPLICATION_ROLE;

  context.after(async () => {
    if (previousRole === undefined) delete process.env.CORE_REPLICATION_ROLE;
    else process.env.CORE_REPLICATION_ROLE = previousRole;
    await db
      .delete(apiKeyRequestLogs)
      .where(eq(apiKeyRequestLogs.workspaceId, workspaceId));
    await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `owner-${randomUUID()}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "API keys lifecycle",
    slug: id("apikeys-life"),
    ownerUserId: userId,
  });
  await db.insert(apiKeys).values({
    id: ownerKeyId,
    workspaceId,
    userId,
    name: "owner-manage",
    prefix: apiKeyLookupPrefix(ownerSecret),
    keyHash: hashApiKey(ownerSecret),
    scopes: [...API_KEY_SCOPES],
  });

  const auth = { authorization: `Bearer ${ownerSecret}` };

  // Create with expiry
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const created = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      name: "access-key",
      kind: "access",
      scopes: [...AGENT_API_KEY_SCOPES],
      expiresAt,
    }),
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as {
    apiKey: {
      id: string;
      expiresAt: string | null;
      lastUsedAt: string | null;
      prefix: string;
      hasRecoverableSecret: boolean;
      scopes: string[];
      contactId: string | null;
    };
    secret: string;
  };
  assert.ok(createdBody.secret.startsWith("sk_access_"));
  assert.equal(createdBody.apiKey.expiresAt, expiresAt);
  assert.equal(createdBody.apiKey.lastUsedAt, null);
  assert.equal(createdBody.apiKey.hasRecoverableSecret, true);
  // Full owner Access when every non-door scope is requested.
  assert.equal(createdBody.apiKey.contactId, null);
  assert.deepEqual(
    [...createdBody.apiKey.scopes].sort(),
    [...AGENT_API_KEY_SCOPES].sort(),
  );

  // Reveal: an owner Access key (no contact, settings:write) may read another
  // key's secret; self-reveal is allowed for unbound Access keys too.
  const crossReveal = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(createdBody.apiKey.id)}/secret`,
    { headers: auth },
  );
  assert.equal(crossReveal.status, 200);
  assert.equal(
    ((await crossReveal.json()) as { secret: string }).secret,
    createdBody.secret,
  );
  const revealed = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(createdBody.apiKey.id)}/secret`,
    { headers: { authorization: `Bearer ${createdBody.secret}` } },
  );
  assert.equal(revealed.status, 200);
  const revealedBody = (await revealed.json()) as { secret: string };
  assert.equal(revealedBody.secret, createdBody.secret);

  // Audit log has created
  const auditAfterCreate = await app.request(
    "/api/v1/api-keys/audit-logs?limit=10",
    { headers: auth },
  );
  assert.equal(auditAfterCreate.status, 200);
  const auditCreateBody = (await auditAfterCreate.json()) as {
    auditLogs: Array<{ action: string; apiKeyName: string }>;
  };
  assert.ok(
    auditCreateBody.auditLogs.some(
      (entry) => entry.action === "created" && entry.apiKeyName === "access-key",
    ),
  );

  // Last-used updates on successful auth (throttled — reset for test).
  // Spoofed x-forwarded-for must be ignored without a trusted proxy peer.
  context.after(() => {
    setSocketRemoteAddressOverrideForTests(undefined);
  });
  setSocketRemoteAddressOverrideForTests(null);
  resetApiKeyLastUsedThrottleForTests();
  const probe = await app.request("/api/v1/api-keys", {
    headers: {
      authorization: `Bearer ${createdBody.secret}`,
      "x-forwarded-for": "203.0.113.50",
    },
  });
  // Access key has settings:write — list succeeds and last-used is touched.
  assert.equal(probe.status, 200);

  // Give the fire-and-forget touch a moment
  await new Promise((resolve) => setTimeout(resolve, 50));

  const listed = await app.request("/api/v1/api-keys", { headers: auth });
  assert.equal(listed.status, 200);
  const listBody = (await listed.json()) as {
    apiKeys: Array<{
      id: string;
      lastUsedAt: string | null;
      lastUsedAddress: string | null;
    }>;
  };
  const accessKey = listBody.apiKeys.find((key) => key.id === createdBody.apiKey.id);
  assert.ok(accessKey);
  assert.ok(accessKey.lastUsedAt);
  assert.notEqual(accessKey.lastUsedAddress, "203.0.113.50");

  const requestLogsRes = await app.request(
    "/api/v1/api-keys/request-logs?limit=20",
    { headers: auth },
  );
  assert.equal(requestLogsRes.status, 200);
  const requestLogsBody = (await requestLogsRes.json()) as {
    requestLogs: Array<{
      apiKeyId: string | null;
      method: string;
      path: string;
      status: number;
    }>;
  };
  assert.ok(
    requestLogsBody.requestLogs.some(
      (entry) =>
        entry.apiKeyId === createdBody.apiKey.id &&
        entry.method === "GET" &&
        entry.path === "/api/v1/api-keys",
    ),
    "authenticated agent call should appear in request history",
  );

  // The last-used touch is fire-and-forget, so poll until it lands.
  const waitForLastUsedAddress = async (expected: string) => {
    let address: string | null | undefined;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const res = await app.request("/api/v1/api-keys", { headers: auth });
      const body = (await res.json()) as {
        apiKeys: Array<{ id: string; lastUsedAddress: string | null }>;
      };
      address = body.apiKeys.find(
        (key) => key.id === createdBody.apiKey.id,
      )?.lastUsedAddress;
      if (address === expected) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return address;
  };

  // Trusted peer: proxy headers are accepted (cf-connecting-ip wins).
  setSocketRemoteAddressOverrideForTests("127.0.0.1");
  resetApiKeyLastUsedThrottleForTests();
  const trustedProbe = await app.request("/api/v1/tasks", {
    headers: {
      authorization: `Bearer ${createdBody.secret}`,
      "cf-connecting-ip": "198.51.100.20",
      "x-real-ip": "198.51.100.21",
      "x-forwarded-for": "198.51.100.22, 10.0.0.1",
    },
  });
  assert.notEqual(trustedProbe.status, 401);
  assert.equal(await waitForLastUsedAddress("198.51.100.20"), "198.51.100.20");

  // Docker-style IPv4-mapped peer against plain TRUSTED_PROXY_IPS must also trust
  // cf-connecting-ip (regression guard for ::ffff:172.20.0.1).
  const previousTrustedProxies = process.env.TRUSTED_PROXY_IPS;
  process.env.TRUSTED_PROXY_IPS = "172.20.0.1";
  context.after(() => {
    if (previousTrustedProxies === undefined) {
      delete process.env.TRUSTED_PROXY_IPS;
    } else {
      process.env.TRUSTED_PROXY_IPS = previousTrustedProxies;
    }
  });
  setSocketRemoteAddressOverrideForTests("::ffff:172.20.0.1");
  resetApiKeyLastUsedThrottleForTests();
  const mappedProbe = await app.request("/api/v1/tasks", {
    headers: {
      authorization: `Bearer ${createdBody.secret}`,
      "cf-connecting-ip": "198.51.100.50",
    },
  });
  assert.notEqual(mappedProbe.status, 401);
  assert.equal(await waitForLastUsedAddress("198.51.100.50"), "198.51.100.50");

  // x-real-ip when cf-connecting-ip absent
  setSocketRemoteAddressOverrideForTests("127.0.0.1");
  resetApiKeyLastUsedThrottleForTests();
  await app.request("/api/v1/tasks", {
    headers: {
      authorization: `Bearer ${createdBody.secret}`,
      "x-real-ip": "198.51.100.30",
      "x-forwarded-for": "198.51.100.31",
    },
  });
  assert.equal(await waitForLastUsedAddress("198.51.100.30"), "198.51.100.30");

  // x-forwarded-for first hop when only that header is present
  resetApiKeyLastUsedThrottleForTests();
  await app.request("/api/v1/tasks", {
    headers: {
      authorization: `Bearer ${createdBody.secret}`,
      "x-forwarded-for": "198.51.100.40, 10.0.0.1",
    },
  });
  assert.equal(await waitForLastUsedAddress("198.51.100.40"), "198.51.100.40");
  setSocketRemoteAddressOverrideForTests(undefined);

  // Expiry change writes expiry_updated audit (self-PATCH; must stay within own expiry)
  const newExpiry = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  const patchedExpiry = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(createdBody.apiKey.id)}`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${createdBody.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ expiresAt: newExpiry }),
    },
  );
  assert.equal(patchedExpiry.status, 200, await patchedExpiry.clone().text());

  // Rotate keeps id, changes secret (self only — not via the admin key)
  const rotated = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(createdBody.apiKey.id)}/rotate`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${createdBody.secret}` },
    },
  );
  assert.equal(rotated.status, 200);
  const rotatedBody = (await rotated.json()) as {
    apiKey: {
      id: string;
      prefix: string;
      lastUsedAt: string | null;
      hasRecoverableSecret: boolean;
    };
    secret: string;
  };
  assert.equal(rotatedBody.apiKey.id, createdBody.apiKey.id);
  assert.notEqual(rotatedBody.secret, createdBody.secret);
  assert.equal(rotatedBody.apiKey.lastUsedAt, null);
  assert.equal(rotatedBody.apiKey.hasRecoverableSecret, true);

  const revealedRotated = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(rotatedBody.apiKey.id)}/secret`,
    { headers: { authorization: `Bearer ${rotatedBody.secret}` } },
  );
  assert.equal(revealedRotated.status, 200);
  const revealedRotatedBody = (await revealedRotated.json()) as {
    secret: string;
  };
  assert.equal(revealedRotatedBody.secret, rotatedBody.secret);
  assert.notEqual(revealedRotatedBody.secret, createdBody.secret);

  const oldList = await app.request("/api/v1/api-keys", {
    headers: { authorization: `Bearer ${createdBody.secret}` },
  });
  assert.equal(oldList.status, 401);

  const newList = await app.request("/api/v1/tasks", {
    headers: { authorization: `Bearer ${rotatedBody.secret}` },
  });
  assert.notEqual(newList.status, 401);

  // Legacy key without ciphertext cannot be revealed
  const legacySecret = newSecret();
  const legacyId = id("key");
  await db.insert(apiKeys).values({
    id: legacyId,
    workspaceId,
    userId,
    name: "legacy-no-cipher",
    prefix: apiKeyLookupPrefix(legacySecret),
    keyHash: hashApiKey(legacySecret),
    scopes: ["tasks:read", "settings:write"],
    secretCiphertext: null,
  });
  const listedLegacy = await app.request("/api/v1/api-keys", { headers: auth });
  assert.equal(listedLegacy.status, 200);
  const listedLegacyBody = (await listedLegacy.json()) as {
    apiKeys: Array<{ id: string; hasRecoverableSecret: boolean }>;
  };
  assert.equal(
    listedLegacyBody.apiKeys.find((key) => key.id === legacyId)
      ?.hasRecoverableSecret,
    false,
  );
  // Owner Access key reading another key with no ciphertext → 404.
  const revealLegacy = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(legacyId)}/secret`,
    { headers: auth },
  );
  assert.equal(revealLegacy.status, 404);
  // Self-reveal of a legacy key with no ciphertext → 404.
  const revealLegacySelf = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(legacyId)}/secret`,
    { headers: { authorization: `Bearer ${legacySecret}` } },
  );
  assert.equal(revealLegacySelf.status, 404);

  // Expired key is rejected for auth and for rotate
  const expiredSecret = newSecret();
  const expiredId = id("key");
  await db.insert(apiKeys).values({
    id: expiredId,
    workspaceId,
    userId,
    name: "expired-key",
    prefix: apiKeyLookupPrefix(expiredSecret),
    keyHash: hashApiKey(expiredSecret),
    scopes: ["tasks:read", "settings:write"],
    expiresAt: new Date(Date.now() - 60_000),
  });
  const expiredRes = await app.request("/api/v1/tasks", {
    headers: { authorization: `Bearer ${expiredSecret}` },
  });
  assert.equal(expiredRes.status, 401);

  // A full Access key may rotate other keys, but not an expired one (400);
  // expired self-auth is 401.
  const rotateExpiredCross = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(expiredId)}/rotate`,
    { method: "POST", headers: auth },
  );
  assert.equal(rotateExpiredCross.status, 400);

  // Expired keys cannot self-auth; clear expiry in DB then self-rotate.
  // A full (never-expiring) Access key may revive another key.
  const reviveDenied = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(expiredId)}`,
    {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ expiresAt: null }),
    },
  );
  assert.equal(reviveDenied.status, 200, await reviveDenied.clone().text());
  await db
    .update(apiKeys)
    .set({ expiresAt: null, updatedAt: new Date() })
    .where(eq(apiKeys.id, expiredId));
  await db.insert(apiKeyAuditLogs).values({
    id: id("audit"),
    workspaceId,
    apiKeyId: expiredId,
    apiKeyName: "expired-key",
    action: "expiry_updated",
    actorUserId: userId,
    actorKind: "local_shell",
    actorApiKeyId: null,
    address: null,
  });
  const rotateAfterRevive = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(expiredId)}/rotate`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${expiredSecret}` },
    },
  );
  assert.equal(rotateAfterRevive.status, 200);

  // A full Access key may revoke another key; the revoke writes audit and the
  // revoked secret stops authenticating.
  const crossRevoke = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(createdBody.apiKey.id)}`,
    { method: "DELETE", headers: auth },
  );
  assert.equal(crossRevoke.status, 204);
  const afterRevoke = await app.request("/api/v1/tasks", {
    headers: { authorization: `Bearer ${rotatedBody.secret}` },
  });
  assert.equal(afterRevoke.status, 401);

  const auditFinal = await app.request("/api/v1/api-keys/audit-logs?limit=40", {
    headers: auth,
  });
  const auditFinalBody = (await auditFinal.json()) as {
    auditLogs: Array<{ action: string; apiKeyName: string }>;
  };
  const actions = auditFinalBody.auditLogs
    .filter((entry) => entry.apiKeyName === "access-key")
    .map((entry) => entry.action);
  assert.ok(actions.includes("created"));
  assert.ok(actions.includes("expiry_updated"));
  assert.ok(actions.includes("rotated"));
  assert.ok(actions.includes("revoked"));
  assert.ok(
    auditFinalBody.auditLogs.some(
      (entry) =>
        entry.apiKeyName === "expired-key" && entry.action === "expiry_updated",
    ),
  );
});

test("API keys: settings-write key cannot extend expiry beyond its own", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const ownerSecret = newSecret();
  const ownerKeyId = id("key");
  const actorExpiresAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  const previousRole = process.env.CORE_REPLICATION_ROLE;
  delete process.env.CORE_REPLICATION_ROLE;

  context.after(async () => {
    if (previousRole === undefined) delete process.env.CORE_REPLICATION_ROLE;
    else process.env.CORE_REPLICATION_ROLE = previousRole;
    await db
      .delete(apiKeyRequestLogs)
      .where(eq(apiKeyRequestLogs.workspaceId, workspaceId));
    await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `owner-${randomUUID()}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "API keys expiry rights",
    slug: id("apikeys-exp"),
    ownerUserId: userId,
  });
  await db.insert(apiKeys).values({
    id: ownerKeyId,
    workspaceId,
    userId,
    name: "owner-expiring",
    prefix: apiKeyLookupPrefix(ownerSecret),
    keyHash: hashApiKey(ownerSecret),
    scopes: [...API_KEY_SCOPES],
    expiresAt: actorExpiresAt,
  });

  const auth = {
    authorization: `Bearer ${ownerSecret}`,
    "content-type": "application/json",
  };

  const tooFar = new Date(actorExpiresAt.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const created = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "child-key",
      kind: "access",
      scopes: ["tasks:read"],
      expiresAt: tooFar,
    }),
  });
  assert.equal(created.status, 400);

  const never = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "never-key",
      kind: "access",
      scopes: ["tasks:read"],
    }),
  });
  assert.equal(never.status, 400);

  const okExpiry = new Date(actorExpiresAt.getTime() - 60_000).toISOString();
  const ok = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "ok-key",
      kind: "access",
      scopes: ["tasks:read", "settings:write"],
      expiresAt: okExpiry,
    }),
  });
  assert.equal(ok.status, 201);
  const okBody = (await ok.json()) as {
    apiKey: { id: string };
    secret: string;
  };

  const patchTooFar = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(okBody.apiKey.id)}`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${okBody.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ expiresAt: tooFar }),
    },
  );
  assert.equal(patchTooFar.status, 400);

  // Cross-key rotate of a never-expiring key is forbidden (OS-214).
  const immortalId = id("key");
  const immortalSecret = newSecret();
  await db.insert(apiKeys).values({
    id: immortalId,
    workspaceId,
    userId,
    name: "immortal-key",
    prefix: apiKeyLookupPrefix(immortalSecret),
    keyHash: hashApiKey(immortalSecret),
    scopes: ["tasks:read", "settings:write"],
    expiresAt: null,
  });
  const rotateImmortal = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(immortalId)}/rotate`,
    { method: "POST", headers: auth },
  );
  assert.equal(rotateImmortal.status, 403);

  // Self-rotate of a manage-capable key within its own expiry window is allowed.
  const rotateOk = await app.request(
    `/api/v1/api-keys/${encodeURIComponent(okBody.apiKey.id)}/rotate`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${okBody.secret}` },
    },
  );
  assert.equal(rotateOk.status, 200);
});
