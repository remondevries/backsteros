import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { decodeJwt } from "jose";
import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES, AGENT_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  contacts,
  taskComments,
  tasks,
  users,
} from "../db/schema.js";
import {
  agentActorUserIdForContact,
  ensureAgentActorUserIdForContact,
  setRemonSessionApiKeyIdsForTests,
} from "../lib/acting-user.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { isLiveBacksterosDatabaseUrl } from "../services/document-search-live-url.js";
import { applyPowerSyncBatch } from "../services/sync.js";
import { createTestWorkspace } from "./test-workspace.js";

if (isLiveBacksterosDatabaseUrl(process.env.DATABASE_URL ?? "")) {
  throw new Error(
    "Refusing to run powersync-os214-lockout against live database `backsteros`.",
  );
}

process.env.POWERSYNC_JWT_SECRET ??=
  "test-powersync-jwt-secret-os214-do-not-use-live";
process.env.POWERSYNC_AUDIENCE ??= "backsteros-powersync";
process.env.POWERSYNC_URL ??= "http://127.0.0.1:6001";

const rowId = () => randomUUID().replaceAll("-", "").slice(0, 21);

test("OS-214 Remon keeps access; agent tokens never carry Remon user_id", async (context) => {
  const app = createApp();
  const ws = await createTestWorkspace("os214-lockout");
  const remonUserId = ws.userId;
  const remonContactId = rowId();
  const agentContactId = rowId();
  const agentKeyId = rowId();
  const remonSessionKeyId = rowId();
  const agentSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const remonSessionSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const deviceId = `device-${randomUUID()}`;

  // Remon contact shares owner email so 0219-style backfill would map it.
  const [owner] = await db
    .select()
    .from(users)
    .where(eq(users.id, remonUserId));
  assert.ok(owner?.email);

  await db.insert(contacts).values([
    {
      id: remonContactId,
      workspaceId: ws.workspaceId,
      key: `RM${rowId().slice(0, 6)}`,
      name: "Remon",
      firstName: "Remon",
      lastName: "Owner",
      email: owner!.email,
    },
    {
      id: agentContactId,
      workspaceId: ws.workspaceId,
      key: `AG${rowId().slice(0, 6)}`,
      name: "Agent",
      firstName: "Agent",
      lastName: "Bot",
      email: `agent-${agentContactId}@example.test`,
    },
  ]);

  await db.insert(apiKeys).values([
    {
      id: remonSessionKeyId,
      workspaceId: ws.workspaceId,
      userId: remonUserId,
      name: "Macbook",
      prefix: apiKeyLookupPrefix(remonSessionSecret),
      keyHash: hashApiKey(remonSessionSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId: null,
    },
    {
      id: agentKeyId,
      workspaceId: ws.workspaceId,
      userId: remonUserId,
      name: "Cursor Agent",
      prefix: apiKeyLookupPrefix(agentSecret),
      keyHash: hashApiKey(agentSecret),
      // Overscoped like the live leak: settings:write + tasks:write.
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId: agentContactId,
    },
  ]);

  setRemonSessionApiKeyIdsForTests([remonSessionKeyId]);
  context.after(async () => {
    setRemonSessionApiKeyIdsForTests([]);
    await ws.cleanup();
    await db
      .delete(users)
      .where(eq(users.id, agentActorUserIdForContact(agentContactId)));
    await sqlClient.end();
  });

  const agentActorId = await ensureAgentActorUserIdForContact({
    contactId: agentContactId,
    displayName: "Cursor Agent",
  });

  const taskId = rowId();
  const now = new Date();
  await db.insert(tasks).values({
    id: taskId,
    workspaceId: ws.workspaceId,
    number: 1,
    title: "OS-214 lockout",
    status: "inbox",
    priority: 0,
    createdAt: now,
    updatedAt: now,
  });

  const contactOnlyId = rowId();
  const userAuthoredId = rowId();
  const unauthoredId = rowId();
  const agentAuthoredId = rowId();
  await db.insert(taskComments).values([
    {
      id: contactOnlyId,
      workspaceId: ws.workspaceId,
      taskId,
      body: "contact-only remon",
      authorUserId: null,
      authorContactId: remonContactId,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: userAuthoredId,
      workspaceId: ws.workspaceId,
      taskId,
      body: "user remon",
      authorUserId: remonUserId,
      authorContactId: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: unauthoredId,
      workspaceId: ws.workspaceId,
      taskId,
      body: "orphan",
      authorUserId: null,
      authorContactId: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: agentAuthoredId,
      workspaceId: ws.workspaceId,
      taskId,
      body: "agent note",
      authorUserId: agentActorId,
      authorContactId: agentContactId,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  // Contact fallback: Remon session JWT has no contact — owner override covers
  // contact-only + unauthored; user-authored matches user id.
  const remonEdit = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `os214-remon-edit-${randomUUID()}`,
    actingUserId: remonUserId,
    actingContactId: remonContactId,
    batch: [
      {
        table: "task_comments",
        op: "PATCH",
        id: contactOnlyId,
        data: { body: "contact edited" },
      },
      {
        table: "task_comments",
        op: "PATCH",
        id: userAuthoredId,
        data: { body: "user edited" },
      },
      {
        table: "task_comments",
        op: "PATCH",
        id: unauthoredId,
        data: { body: "orphan edited" },
      },
    ],
  });
  assert.deepEqual(remonEdit.skipped, []);
  const [c1] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, contactOnlyId));
  const [c2] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, userAuthoredId));
  const [c3] = await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.id, unauthoredId));
  assert.equal(c1?.body, "contact edited");
  assert.equal(c2?.body, "user edited");
  assert.equal(c3?.body, "orphan edited");

  // Owner can moderate agent comments.
  const moderate = await applyPowerSyncBatch({
    workspaceId: ws.workspaceId,
    deviceId,
    mutationId: `os214-moderate-${randomUUID()}`,
    actingUserId: remonUserId,
    batch: [
      {
        table: "task_comments",
        op: "PATCH",
        id: agentAuthoredId,
        data: { body: "moderated" },
      },
    ],
  });
  assert.deepEqual(moderate.skipped, []);

  // Agent key → token must not carry Remon's user id.
  const tokenRes = await app.request("/api/v1/powersync/token", {
    method: "GET",
    headers: { authorization: `Bearer ${agentSecret}` },
  });
  const tokenText = await tokenRes.text();
  assert.equal(tokenRes.status, 200, tokenText);
  const tokenBody = JSON.parse(tokenText) as { token?: string };
  const claims = decodeJwt(tokenBody.token!);
  assert.equal(claims.user_id, agentActorUserIdForContact(agentContactId));
  assert.notEqual(claims.user_id, remonUserId);
  assert.equal(claims.contact_id, agentContactId);

  // Remon session key (by id) still mints Remon's user id.
  const remonTokenRes = await app.request("/api/v1/powersync/token", {
    method: "GET",
    headers: { authorization: `Bearer ${remonSessionSecret}` },
  });
  const remonTokenText = await remonTokenRes.text();
  assert.equal(remonTokenRes.status, 200, remonTokenText);
  const remonClaims = decodeJwt(
    (JSON.parse(remonTokenText) as { token: string }).token,
  );
  assert.equal(remonClaims.user_id, remonUserId);

  // Agent JWT write cannot edit Remon's user-authored comment.
  const agentWrite = await app.request("/api/v1/powersync/write", {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      device_id: deviceId,
      mutation_id: `os214-agent-hijack-${randomUUID()}`,
      batch: [
        {
          table: "task_comments",
          op: "PATCH",
          id: userAuthoredId,
          data: { body: "stolen by agent" },
        },
      ],
    }),
  });
  const agentWriteText = await agentWrite.text();
  assert.equal(agentWrite.status, 200, agentWriteText);
  const agentWriteBody = JSON.parse(agentWriteText) as {
    skipped?: Array<{ reason: string }>;
  };
  assert.ok(
    (agentWriteBody.skipped ?? []).some(
      (row) => row.reason === "TASK_COMMENT_NOT_OWNED",
    ),
  );

  // REST 403 for agent on Remon's comment.
  const restPatch = await app.request(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/comments/${encodeURIComponent(userAuthoredId)}`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${agentSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ body: "rest steal" }),
    },
  );
  assert.equal(restPatch.status, 403, await restPatch.text());

  // Remon REST can still edit (session key id allowlist → Remon actor).
  const remonRest = await app.request(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/comments/${encodeURIComponent(userAuthoredId)}`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${remonSessionSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ body: "remon rest ok" }),
    },
  );
  assert.equal(remonRest.status, 200, await remonRest.text());

  // Narrow agent scopes without settings:write cannot mint a token at all.
  const narrowSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  await db.insert(apiKeys).values({
    id: rowId(),
    workspaceId: ws.workspaceId,
    userId: remonUserId,
    name: "Narrow Agent",
    prefix: apiKeyLookupPrefix(narrowSecret),
    keyHash: hashApiKey(narrowSecret),
    scopes: [...AGENT_KEY_SCOPES],
    contactId: agentContactId,
  });
  const narrowToken = await app.request("/api/v1/powersync/token", {
    method: "GET",
    headers: { authorization: `Bearer ${narrowSecret}` },
  });
  assert.equal(narrowToken.status, 401);
});
