/** Local-core's key list shows a key's latest use on either core. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import { apiKeys } from "../db/schema.js";
import {
  apiKeyLookupPrefix,
  generateApiKeySecret,
  hashApiKey,
} from "../lib/crypto.js";
import { handleCloudApiKeyLastUsed } from "../services/api-key-admin-cloud.js";
import { resolveLocalShellOwner } from "../services/local-shell-auth.js";

const ENV = {
  CORE_REPLICATION_ROLE: "local",
  CORE_REPLICATION_PEER_URL: "http://cloud.test:8788",
  CORE_REPLICATION_SECRET: "last-used-repl-secret-not-admin!!!!",
  CORE_KEY_ADMIN_SECRET: "last-used-admin-secret-32-bytes!!!",
};

after(async () => {
  await sqlClient.end();
});

test("key list on local-core includes use that only cloud saw", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const previous = Object.fromEntries(
    Object.keys(ENV).map((name) => [name, process.env[name]]),
  );
  const originalFetch = globalThis.fetch;
  const ids: string[] = [];
  Object.assign(process.env, ENV);
  context.after(async () => {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const id of ids) await db.delete(apiKeys).where(eq(apiKeys.id, id));
  });

  async function insertKey(name: string, scopes: string[]) {
    const secret = generateApiKeySecret();
    const id = `${name}-${randomUUID()}`;
    ids.push(id);
    await db.insert(apiKeys).values({
      id,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      name,
      prefix: apiKeyLookupPrefix(secret),
      keyHash: hashApiKey(secret),
      scopes,
    });
    return { id, secret };
  }
  const manager = await insertKey("last-used-manager", ["settings:write", "tasks:read"]);
  const target = await insertKey("last-used-target", ["tasks:read"]);
  const usedOnCloud = new Date("2026-12-29T07:50:00.000Z");

  // Both roles share one test database: stand in for cloud's own row while it answers.
  const asCloud: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/internal/core-replication/api-keys/last-used");
    const setUsed = (lastUsedAt: Date | null) =>
      db.update(apiKeys).set({ lastUsedAt }).where(eq(apiKeys.id, target.id));
    await setUsed(usedOnCloud);
    process.env.CORE_REPLICATION_ROLE = "cloud";
    try {
      return await app.request(url.pathname, init);
    } finally {
      process.env.CORE_REPLICATION_ROLE = "local";
      await setUsed(null);
    }
  };

  async function listTarget() {
    const res = await app.request("/api/v1/api-keys", {
      headers: { Authorization: `Bearer ${manager.secret}` },
    });
    assert.equal(res.status, 200);
    const { apiKeys: listed } = (await res.json()) as {
      apiKeys: Array<{ id: string; lastUsedAt: string | null }>;
    };
    return listed.find((key) => key.id === target.id);
  }

  globalThis.fetch = asCloud;
  assert.equal((await listTarget())?.lastUsedAt, usedOnCloud.toISOString());

  // Cloud down, or too old to know the route: the list still answers with its own times.
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  assert.equal((await listTarget())?.lastUsedAt, null);
  globalThis.fetch = async () => Response.json({ error: "Not found" }, { status: 404 });
  assert.equal((await listTarget())?.lastUsedAt, null);

  // Cloud decides for itself who may ask.
  const ask = (apiKeyId: string, scopes: string[]) =>
    handleCloudApiKeyLastUsed({
      actor: {
        userId: owner.userId,
        workspaceId: owner.workspaceId,
        kind: "api_key",
        apiKeyId,
        scopes,
      },
    });
  assert.equal((await ask(manager.id, ["settings:write"])).status, 200);
  assert.equal((await ask(target.id, ["tasks:read"])).status, 403);
  assert.equal((await ask("unknown-key", ["settings:write"])).status, 403);
});
