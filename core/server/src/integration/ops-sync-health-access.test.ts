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
import { apiKeyAuditLogs, apiKeys, contacts, syncEvents } from "../db/schema.js";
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

test("ops changes: newest-first list without payloads, detail with payload, paging and filters", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const entity = `ops_test_${randomUUID().slice(0, 8)}`;
  const mutationIds = [id("ops-m1"), id("ops-m2"), id("ops-m3")];

  context.after(async () => {
    for (const mutationId of mutationIds) {
      await db.delete(syncEvents).where(eq(syncEvents.mutationId, mutationId));
    }
  });

  await db.insert(syncEvents).values(
    mutationIds.map((mutationId, index) => ({
      workspaceId: owner.workspaceId,
      mutationId,
      deviceId: null,
      entity,
      entityId: `row-${index}`,
      operation: index === 2 ? "delete" : "upsert",
      payload: { title: `Row ${index}`, secretBody: "not in the list" },
    })),
  );

  const shell = { authorization: "Bearer local" };
  const list = await app.request(`/api/v1/ops/changes?entity=${entity}&limit=2`, { headers: shell });
  assert.equal(list.status, 200);
  const body = (await list.json()) as {
    events: Array<{ cursor: number; entityId: string; label: string | null; operation: string }>;
    nextBefore: number | null;
  };
  assert.deepEqual(body.events.map((event) => event.entityId), ["row-2", "row-1"]);
  assert.equal(body.events[0]?.label, "Row 2");
  assert.ok(!JSON.stringify(body).includes("not in the list"), "list carries no payloads");
  assert.ok(body.nextBefore);

  const next = await app.request(`/api/v1/ops/changes?entity=${entity}&before=${body.nextBefore}`, { headers: shell });
  const nextBody = (await next.json()) as { events: Array<{ entityId: string }>; nextBefore: number | null };
  assert.deepEqual(nextBody.events.map((event) => event.entityId), ["row-0"]);
  assert.equal(nextBody.nextBefore, null);

  const deletes = await app.request(`/api/v1/ops/changes?entity=${entity}&operation=delete`, { headers: shell });
  const deleteBody = (await deletes.json()) as { events: Array<{ entityId: string }> };
  assert.deepEqual(deleteBody.events.map((event) => event.entityId), ["row-2"]);

  const detail = await app.request(`/api/v1/ops/changes/${body.events[0]?.cursor}`, { headers: shell });
  assert.equal(detail.status, 200);
  const detailBody = (await detail.json()) as { event: { payload: { secretBody?: string } } };
  assert.equal(detailBody.event.payload.secretBody, "not in the list");

  assert.equal((await app.request("/api/v1/ops/changes/999999999", { headers: shell })).status, 404);
  assert.equal((await app.request("/api/v1/ops/changes")).status, 401, "no auth");
});
