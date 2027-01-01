import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db } from "../db/index.js";
import { apiKeys, users, workspaces } from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";

test("BinaryCocoa settings save the connection and never return the token", async (context) => {
  const app = createApp();
  const userId = `user-${randomUUID()}`;
  const workspaceId = `ws-${randomUUID()}`;
  const secret = `sk_live_${randomUUID().replaceAll("-", "")}`;

  context.after(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: `clerk-${userId}`,
    email: "binarycocoa@test.com",
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "BinaryCocoa test",
    slug: `slug-${randomUUID()}`,
    ownerUserId: userId,
  });
  await db.insert(apiKeys).values({
    id: `key-${randomUUID()}`,
    workspaceId,
    userId,
    name: "settings",
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });

  const send = async (path = "", patch?: Record<string, string>) => {
    const response = await app.request(`/api/v1/settings/binarycocoa${path}`, {
      method: patch ? "PATCH" : "GET",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: patch ? JSON.stringify(patch) : undefined,
    });
    const text = await response.text();
    assert.equal(text.includes("kimai-token-12345"), false);
    return { status: response.status, body: JSON.parse(text) };
  };

  assert.deepEqual((await send()).body, {
    baseUrl: null,
    apiTokenConfigured: false,
    apiTokenPreview: null,
    connected: false,
    meetingActivityId: null,
  });

  const saved = await send("", {
    baseUrl: "https://time.example.com/en/timesheet/",
    apiToken: "kimai-token-12345",
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, {
    baseUrl: "https://time.example.com",
    apiTokenConfigured: true,
    apiTokenPreview: "••••…2345",
    connected: true,
    meetingActivityId: null,
  });

  const refused = await send("", { baseUrl: "http://time.example.com" });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /https address/);

  // A refused or partial save leaves the other field alone.
  const cleared = await send("", { baseUrl: "" });
  assert.equal(cleared.body.baseUrl, null);
  assert.equal(cleared.body.apiTokenConfigured, true);
  assert.equal(cleared.body.connected, false);

  const tested = await send("/test");
  assert.equal(tested.body.ok, false);
  assert.match(tested.body.error, /Save both/);
});
