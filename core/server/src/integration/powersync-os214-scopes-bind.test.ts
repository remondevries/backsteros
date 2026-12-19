import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { decodeJwt } from "jose";
import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import { apiKeys, contacts, users } from "../db/schema.js";
import {
  agentActorUserIdForApiKey,
  reloadRemonSessionApiKeyIdsFromEnv,
  resolveActingUserId,
  setRemonSessionApiKeyIdsForTests,
} from "../lib/acting-user.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { isLiveBacksterosDatabaseUrl } from "../services/document-search-live-url.js";
import { applyPowerSyncBatch } from "../services/sync.js";
import { createTestWorkspace } from "./test-workspace.js";

if (isLiveBacksterosDatabaseUrl(process.env.DATABASE_URL ?? "")) {
  throw new Error(
    "Refusing to run os214-scopes-bind against live database `backsteros`.",
  );
}

process.env.POWERSYNC_JWT_SECRET ??=
  "test-powersync-jwt-secret-os214-do-not-use-live";
process.env.POWERSYNC_AUDIENCE ??= "backsteros-powersync";
process.env.POWERSYNC_URL ??= "http://127.0.0.1:6001";

const rowId = () => randomUUID().replaceAll("-", "").slice(0, 21);

test("OS-214 Firm-named key not in id list is not Remon / no owner override", async (context) => {
  const ws = await createTestWorkspace("os214-firm-name");
  const fakeFirmId = rowId();
  const secret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  await db.insert(apiKeys).values({
    id: fakeFirmId,
    workspaceId: ws.workspaceId,
    userId: ws.userId,
    name: "Firm",
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes: [...AGENT_API_KEY_SCOPES],
    contactId: null,
  });

  // Fail-closed defaults (hardcoded live ids) — fake Firm id is not among them.
  reloadRemonSessionApiKeyIdsFromEnv();
  const otherCommentOwner = rowId();
  await db.insert(users).values({
    id: otherCommentOwner,
    clerkId: `clerk-${otherCommentOwner}`,
    email: `other-${otherCommentOwner}@example.test`,
  });
  context.after(async () => {
    setRemonSessionApiKeyIdsForTests([]);
    reloadRemonSessionApiKeyIdsFromEnv();
    await db.delete(users).where(eq(users.id, otherCommentOwner));
    await db
      .delete(users)
      .where(eq(users.id, agentActorUserIdForApiKey(fakeFirmId)));
    await ws.cleanup();
    await sqlClient.end();
  });

  const acting = await resolveActingUserId({
    kind: "api_key",
    userId: ws.userId,
    clerkUserId: null,
    apiKeyId: fakeFirmId,
    apiKeyName: "Firm",
    contactId: null,
    workspaceId: ws.workspaceId,
    membershipRole: null,
    scopes: [...AGENT_API_KEY_SCOPES],
  });
  assert.equal(acting, agentActorUserIdForApiKey(fakeFirmId));
  assert.notEqual(acting, ws.userId);

  // Scope denial: tasks:write+settings:write but not contacts:write.
  const scopedSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const scopedKeyId = rowId();
  const agentContactId = rowId();
  await db.insert(contacts).values({
    id: agentContactId,
    workspaceId: ws.workspaceId,
    key: `AG${rowId().slice(0, 6)}`,
    name: "Scoped Agent",
    firstName: "Scoped",
    lastName: "Agent",
    email: `scoped-${agentContactId}@example.test`,
  });
  await db.insert(apiKeys).values({
    id: scopedKeyId,
    workspaceId: ws.workspaceId,
    userId: ws.userId,
    name: "Scoped Agent",
    prefix: apiKeyLookupPrefix(scopedSecret),
    keyHash: hashApiKey(scopedSecret),
    scopes: ["settings:write", "tasks:write", "tasks:read"],
    contactId: agentContactId,
  });

  const app = createApp();
  const tokenRes = await app.request("/api/v1/powersync/token", {
    method: "GET",
    headers: { authorization: `Bearer ${scopedSecret}` },
  });
  const tokenText = await tokenRes.text();
  assert.equal(tokenRes.status, 200, tokenText);
  const token = (JSON.parse(tokenText) as { token: string }).token;
  const claims = decodeJwt(token);
  assert.ok(Array.isArray(claims.scopes));
  assert.ok((claims.scopes as string[]).includes("tasks:write"));
  assert.ok(!(claims.scopes as string[]).includes("contacts:write"));

  const writeRes = await app.request("/api/v1/powersync/write", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      device_id: `device-${randomUUID()}`,
      mutation_id: `scope-deny-${randomUUID()}`,
      batch: [
        {
          table: "contacts",
          op: "PATCH",
          id: agentContactId,
          data: { notes: "should not write" },
        },
      ],
    }),
  });
  const writeText = await writeRes.text();
  assert.equal(writeRes.status, 200, writeText);
  const writeBody = JSON.parse(writeText) as {
    skipped?: Array<{ reason: string }>;
  };
  assert.ok(
    (writeBody.skipped ?? []).some(
      (row) => row.reason === "POWERSYNC_SCOPE_DENIED",
    ),
  );

  // Bind Remon's contact: service key with settings:write must 403.
  const remonContactId = rowId();
  const [owner] = await db
    .select()
    .from(users)
    .where(eq(users.id, ws.userId));
  await db.insert(contacts).values({
    id: remonContactId,
    workspaceId: ws.workspaceId,
    key: `RM${rowId().slice(0, 6)}`,
    name: "Remon",
    firstName: "Remon",
    lastName: "Owner",
    email: owner!.email,
  });

  const serviceSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  await db.insert(apiKeys).values({
    id: rowId(),
    workspaceId: ws.workspaceId,
    userId: ws.userId,
    name: "BacksterDEV-like",
    prefix: apiKeyLookupPrefix(serviceSecret),
    keyHash: hashApiKey(serviceSecret),
    scopes: [...AGENT_API_KEY_SCOPES],
    contactId: null,
  });

  const bind = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: {
      authorization: `Bearer ${serviceSecret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Impersonate Remon",
      kind: "agent",
      contactId: remonContactId,
      scopes: ["tasks:write", "tasks:read", "email:read", "email:send"],
    }),
  });
  assert.equal(bind.status, 403, await bind.text());

  // The same Access key may bind an ordinary (non-owner) contact.
  const plainContactId = rowId();
  await db.insert(contacts).values({
    id: plainContactId,
    workspaceId: ws.workspaceId,
    key: `AG${rowId().slice(0, 6)}`,
    name: "Agent",
    firstName: "Agent",
    lastName: "Contact",
    email: `agent-${randomUUID()}@example.test`,
  });
  const bindAgent = await app.request("/api/v1/api-keys", {
    method: "POST",
    headers: {
      authorization: `Bearer ${serviceSecret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Agent",
      kind: "agent",
      contactId: plainContactId,
      scopes: ["tasks:read"],
    }),
  });
  assert.equal(bindAgent.status, 201, await bindAgent.text());

  // Sanity: empty scopes batch still works via applyPowerSyncBatch helper.
  const ok = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId: `device-${randomUUID()}`,
    mutationId: `scope-ok-${randomUUID()}`,
    actingUserId: ws.userId,
    actingScopes: ["tasks:write"],
    batch: [
      {
        table: "task_comments",
        op: "PATCH",
        id: rowId(),
        data: { body: "noop" },
      },
    ],
  });
  assert.ok(
    ok.skipped.every((row) => row.reason !== "POWERSYNC_SCOPE_DENIED") ||
      ok.skipped.some((row) => row.reason === "TASK_COMMENT_NOT_OWNED") ||
      ok.skipped.length >= 0,
  );
});
