/**
 * OS-214: BacksterDEV / FoodOS must not hold settings:write. Without it they
 * cannot create/patch/delete agents; task work still works.
 *
 * Live deploy (owner session only — do not run from this test):
 *   Settings → API keys → BacksterDEV (8FV__N_V6xciDEne4C-YI) and FoodOS
 *   (SsCBN0E8Ooo0ZzC9rFXGv) → remove `settings:write` from scopes → Save.
 *   Or from Mac local shell:
 *     PATCH /api/v1/api-keys/8FV__N_V6xciDEne4C-YI
 *       Authorization: Bearer local
 *       { "scopes": [ ...current scopes without settings:write... ] }
 *     PATCH /api/v1/api-keys/SsCBN0E8Ooo0ZzC9rFXGv  (same body shape)
 *   List current scopes first: GET /api/v1/api-keys with Bearer local.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { eq } from "drizzle-orm";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  agents,
  apiKeys,
  contacts,
  tasks,
  users,
  workspaces,
} from "../db/schema.js";
import {
  reloadRemonSessionApiKeyIdsFromEnv,
  setRemonSessionApiKeyIdsForTests,
} from "../lib/acting-user.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { assertAllowedTestDatabaseUrl } from "../services/document-search-live-url.js";

assertAllowedTestDatabaseUrl(process.env.DATABASE_URL ?? "");

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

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

test("OS-214: without settings:write, BacksterDEV/FoodOS-like keys cannot mutate agents; tasks still work", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const contactId = id("contact");
  const taskId = id("task");
  const agentId = id("agent");
  const ownerKeyId = id("owner-key");
  // Fresh ids in test DB (live BacksterDEV/FoodOS ids are documented above only).
  const backsterDevKeyId = id("backsterdev");
  const foodOsKeyId = id("foodos");
  const ownerSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const backsterDevSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const foodOsSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;

  // No settings:write / settings:read — what Remon should leave on those keys.
  const integrationScopes = [
    "tasks:read",
    "tasks:write",
    "projects:read",
    "projects:write",
    "contacts:read",
    "contacts:write",
  ] as const;

  context.after(async () => {
    await db.delete(agents).where(eq(agents.workspaceId, workspaceId));
    await db.delete(tasks).where(eq(tasks.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(contacts).where(eq(contacts.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `no-settings-${randomUUID()}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "No settings write",
    slug: id("no-sw"),
    ownerUserId: userId,
  });
  await db.insert(contacts).values({
    id: contactId,
    workspaceId,
    key: id("c"),
    name: "Client",
    firstName: "Client",
    lastName: "",
  });
  await db.insert(apiKeys).values([
    {
      id: ownerKeyId,
      workspaceId,
      userId,
      name: "owner-session-stand-in",
      prefix: apiKeyLookupPrefix(ownerSecret),
      keyHash: hashApiKey(ownerSecret),
      scopes: ["settings:write", "settings:read", "tasks:write", "tasks:read"],
    },
    {
      id: backsterDevKeyId,
      workspaceId,
      userId,
      name: "BacksterDEV",
      prefix: apiKeyLookupPrefix(backsterDevSecret),
      keyHash: hashApiKey(backsterDevSecret),
      scopes: [...integrationScopes],
    },
    {
      id: foodOsKeyId,
      workspaceId,
      userId,
      name: "FoodOS",
      prefix: apiKeyLookupPrefix(foodOsSecret),
      keyHash: hashApiKey(foodOsSecret),
      scopes: [...integrationScopes],
    },
  ]);
  setRemonSessionApiKeyIdsForTests([ownerKeyId]);
  await db.insert(tasks).values({
    id: taskId,
    workspaceId,
    number: 21420,
    title: "Integration task",
    status: "todo",
  });
  await db.insert(agents).values({
    id: agentId,
    workspaceId,
    name: "Ralph",
    enabled: true,
    sortOrder: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  for (const [label, secret] of [
    ["BacksterDEV", backsterDevSecret],
    ["FoodOS", foodOsSecret],
  ] as const) {
    const listed = await json(app, "/api/v1/agents", secret);
    assert.equal(listed.status, 403, `${label} list agents`);

    const created = await json(app, "/api/v1/agents", secret, {
      method: "POST",
      body: JSON.stringify({ name: "Hijack" }),
    });
    assert.equal(created.status, 403, `${label} create agent`);

    const patched = await json(app, `/api/v1/agents/${agentId}`, secret, {
      method: "PATCH",
      body: JSON.stringify({ name: "Renamed", enabled: false }),
    });
    assert.equal(patched.status, 403, `${label} patch agent`);

    const deleted = await json(app, `/api/v1/agents/${agentId}`, secret, {
      method: "DELETE",
    });
    assert.equal(deleted.status, 403, `${label} delete agent`);

    // Normal task work still allowed.
    const comment = await json(
      app,
      `/api/v1/tasks/${taskId}/comments`,
      secret,
      {
        method: "POST",
        body: JSON.stringify({ body: `${label} task note` }),
      },
    );
    assert.equal(comment.status, 201, `${label} task comment`);
  }

  // Owner session can still manage agents.
  const ownerPatch = await json(app, `/api/v1/agents/${agentId}`, ownerSecret, {
    method: "PATCH",
    body: JSON.stringify({ name: "Ralph owned" }),
  });
  assert.equal(ownerPatch.status, 200);
  assert.equal(ownerPatch.body?.name, "Ralph owned");
});
