/**
 * API key audit and request logs can be narrowed to one key (Firm's key detail).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq, inArray } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import { apiKeyAuditLogs, apiKeyRequestLogs, apiKeys } from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { resolveLocalShellOwner } from "../services/local-shell-auth.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const newSecret = (kind: string) => `sk_${kind}_${randomUUID().replaceAll("-", "")}`;

after(async () => {
  await sqlClient.end();
});

test("api key logs: apiKeyId narrows audit and request logs to one key", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const access = { id: id("logs-access"), secret: newSecret("access") };
  const other = { id: id("logs-other"), secret: newSecret("agent") };

  context.after(async () => {
    for (const key of [access, other]) {
      await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.apiKeyId, key.id));
      await db.delete(apiKeyRequestLogs).where(eq(apiKeyRequestLogs.apiKeyId, key.id));
    }
    await db.delete(apiKeys).where(inArray(apiKeys.id, [access.id, other.id]));
  });

  const base = (key: { id: string; secret: string }, name: string) => ({
    id: key.id,
    workspaceId: owner.workspaceId,
    userId: owner.userId,
    name,
    prefix: apiKeyLookupPrefix(key.secret),
    keyHash: hashApiKey(key.secret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });
  await db.insert(apiKeys).values([base(access, "Logs access"), base(other, "Logs other")]);
  await db.insert(apiKeyAuditLogs).values([
    { id: id("audit"), workspaceId: owner.workspaceId, apiKeyId: other.id, apiKeyName: "Logs other", action: "created" },
    { id: id("audit"), workspaceId: owner.workspaceId, apiKeyId: other.id, apiKeyName: "Logs other", action: "rotated" },
  ]);
  await db.insert(apiKeyRequestLogs).values([
    { id: id("req"), workspaceId: owner.workspaceId, apiKeyId: other.id, apiKeyName: "Logs other", method: "GET", path: "/api/v1/tasks", status: 200 },
  ]);

  const get = (path: string) =>
    app.request(path, { headers: { authorization: `Bearer ${access.secret}` } });

  const audit = await get(`/api/v1/api-keys/audit-logs?apiKeyId=${other.id}`);
  assert.equal(audit.status, 200);
  const auditRows = ((await audit.json()) as { auditLogs: { apiKeyId: string }[] }).auditLogs;
  assert.equal(auditRows.length, 2);
  assert.ok(auditRows.every((row) => row.apiKeyId === other.id));

  const requests = await get(`/api/v1/api-keys/request-logs?apiKeyId=${other.id}`);
  assert.equal(requests.status, 200);
  const requestRows = ((await requests.json()) as { requestLogs: { apiKeyId: string; path: string }[] }).requestLogs;
  assert.equal(requestRows.length, 1);
  assert.equal(requestRows[0]?.path, "/api/v1/tasks");
});
