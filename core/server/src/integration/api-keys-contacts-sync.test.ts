/** An owner Access key (Firm) can create a Contacts sync key that works over CardDAV. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeyAuditLogs,
  apiKeyRequestLogs,
  apiKeys,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
  await sqlClient.end();
});

test("API keys: an Access key creates a Contacts sync key", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const ownerSecret = `sk_access_${randomUUID().replaceAll("-", "")}`;
  const previousRole = process.env.CORE_REPLICATION_ROLE;
  delete process.env.CORE_REPLICATION_ROLE;

  context.after(async () => {
    if (previousRole === undefined) delete process.env.CORE_REPLICATION_ROLE;
    else process.env.CORE_REPLICATION_ROLE = previousRole;
    await db.delete(apiKeyRequestLogs).where(eq(apiKeyRequestLogs.workspaceId, workspaceId));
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
    name: "Contacts sync keys",
    slug: id("apikeys-contacts"),
    ownerUserId: userId,
  });
  await db.insert(apiKeys).values({
    id: id("key"),
    workspaceId,
    userId,
    name: "Firm",
    prefix: apiKeyLookupPrefix(ownerSecret),
    keyHash: hashApiKey(ownerSecret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const discover = (secret: string) =>
    app.request("/dav/contacts/", {
      method: "PROPFIND",
      headers: {
        authorization: `Basic ${Buffer.from(`backsteros:${secret}`).toString("base64")}`,
        depth: "0",
      },
    });

  const created = await post("/api/v1/api-keys", {
    name: "iPhone",
    kind: "carddav",
    scopes: ["carddav"],
  });
  assert.equal(created.status, 201);
  const { apiKey, secret } = (await created.json()) as {
    apiKey: { id: string; scopes: string[]; contactId: string | null };
    secret: string;
  };
  assert.ok(secret.startsWith("sk_contacts_"));
  assert.deepEqual(apiKey.scopes, ["carddav"]);
  assert.equal(apiKey.contactId, null);
  assert.equal((await discover(secret)).status, 207);

  // Rotating keeps the type, so the new secret has the same prefix.
  const rotated = await post(`/api/v1/api-keys/${apiKey.id}/rotate`, {});
  assert.equal(rotated.status, 200);
  const next = ((await rotated.json()) as { secret: string }).secret;
  assert.ok(next.startsWith("sk_contacts_"));
  assert.equal((await discover(next)).status, 207);
  assert.equal((await discover(secret)).status, 401);
});
