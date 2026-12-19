/**
 * Ops sync health: owner shell and full owner Access keys (Firm) may read it;
 * agent-bound, expiring or settings-less keys may not.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import { apiKeyAuditLogs, apiKeys, contacts } from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { resolveLocalShellOwner } from "../services/local-shell-auth.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const newSecret = (kind: string) => `sk_${kind}_${randomUUID().replaceAll("-", "")}`;

after(async () => {
  await sqlClient.end();
});

test("ops sync-health: owner Access key reads it; agent, expiring and settings-less keys do not", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const contactId = id("ops-agent-contact");
  const keys = {
    access: { id: id("ops-access"), secret: newSecret("access") },
    agent: { id: id("ops-agent"), secret: newSecret("agent") },
    expiring: { id: id("ops-expiring"), secret: newSecret("access") },
    noSettings: { id: id("ops-nosettings"), secret: newSecret("access") },
  };

  context.after(async () => {
    for (const key of Object.values(keys)) {
      await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.apiKeyId, key.id));
      await db.delete(apiKeys).where(eq(apiKeys.id, key.id));
    }
    await db.delete(contacts).where(eq(contacts.id, contactId));
  });

  await db.insert(contacts).values({ id: contactId, workspaceId: owner.workspaceId, key: `OP${randomUUID().slice(0, 6)}`, name: "Ops agent", firstName: "Ops", lastName: "Agent" });
  const base = (key: { id: string; secret: string }, name: string) => ({
    id: key.id,
    workspaceId: owner.workspaceId,
    userId: owner.userId,
    name,
    prefix: apiKeyLookupPrefix(key.secret),
    keyHash: hashApiKey(key.secret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });
  await db.insert(apiKeys).values([
    base(keys.access, "Ops access"),
    { ...base(keys.agent, "Ops agent"), contactId },
    { ...base(keys.expiring, "Ops expiring"), expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
    {
      ...base(keys.noSettings, "Ops no settings"),
      scopes: AGENT_API_KEY_SCOPES.filter((scope) => !scope.startsWith("settings:")),
    },
  ]);

  const read = (secret: string) =>
    app.request("/api/v1/ops/sync-health", { headers: { authorization: `Bearer ${secret}` } });

  const shell = await app.request("/api/v1/ops/sync-health", { headers: { authorization: "Bearer local" } });
  assert.equal(shell.status, 200, "owner shell");

  const access = await read(keys.access.secret);
  assert.equal(access.status, 200, "owner Access key");
  const body = (await access.json()) as Record<string, unknown>;
  assert.ok("replicationDeadLetterCount" in body);
  assert.ok("replicationPull" in body);

  assert.equal((await read(keys.agent.secret)).status, 401, "agent key");
  assert.equal((await read(keys.expiring.secret)).status, 401, "expiring Access key");
  assert.equal((await read(keys.noSettings.secret)).status, 401, "Access key without settings");
});
