/** Applications keys can belong to a project; no other kind can. */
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
  projects,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { sanitizeApiKeyRow } from "../services/core-replication/sync.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
  await sqlClient.end();
});

test("API keys: Applications keys link to a project", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const otherWorkspaceId = id("workspace");
  const projectId = id("project");
  const otherProjectId = id("project");
  const foreignProjectId = id("project");
  const ownerSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const previousRole = process.env.CORE_REPLICATION_ROLE;
  delete process.env.CORE_REPLICATION_ROLE;

  context.after(async () => {
    if (previousRole === undefined) delete process.env.CORE_REPLICATION_ROLE;
    else process.env.CORE_REPLICATION_ROLE = previousRole;
    await db.delete(apiKeyRequestLogs).where(eq(apiKeyRequestLogs.workspaceId, workspaceId));
    await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    for (const ws of [workspaceId, otherWorkspaceId]) {
      await db.delete(projects).where(eq(projects.workspaceId, ws));
      await db.delete(workspaces).where(eq(workspaces.id, ws));
    }
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `owner-${randomUUID()}@example.test`,
  });
  await db.insert(workspaces).values(
    [workspaceId, otherWorkspaceId].map((ws) => ({
      id: ws,
      name: "API key projects",
      slug: id("apikeys-project"),
      ownerUserId: userId,
    })),
  );
  await db.insert(projects).values([
    { id: projectId, workspaceId, key: "HGP", name: "Herdr" },
    { id: otherProjectId, workspaceId, key: "TWO", name: "Second" },
    { id: foreignProjectId, workspaceId: otherWorkspaceId, key: "FOR", name: "Foreign" },
  ]);
  await db.insert(apiKeys).values({
    id: id("key"),
    workspaceId,
    userId,
    name: "owner-manage",
    prefix: apiKeyLookupPrefix(ownerSecret),
    keyHash: hashApiKey(ownerSecret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });

  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${ownerSecret}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = (body: Record<string, unknown>) =>
    send("POST", "/api/v1/api-keys", { name: "Herdr", scopes: ["tasks:read"], ...body });

  const created = await create({ kind: "applications", projectId });
  assert.equal(created.status, 201);
  const { apiKey } = (await created.json()) as {
    apiKey: { id: string; projectId: string | null };
  };
  assert.equal(apiKey.projectId, projectId);

  const listed = (await (await send("GET", "/api/v1/api-keys")).json()) as {
    apiKeys: Array<{ id: string; projectId: string | null }>;
  };
  assert.equal(listed.apiKeys.find((key) => key.id === apiKey.id)?.projectId, projectId);

  // Another project, then none.
  const path = `/api/v1/api-keys/${apiKey.id}`;
  const moved = await send("PATCH", path, { projectId: otherProjectId });
  assert.equal(moved.status, 200);
  assert.equal(((await moved.json()) as { projectId: string }).projectId, otherProjectId);
  const detached = await send("PATCH", path, { projectId: null });
  assert.equal(((await detached.json()) as { projectId: null }).projectId, null);

  // Unknown project, or one from another workspace.
  assert.equal((await create({ kind: "applications", projectId: "nope" })).status, 404);
  assert.equal((await send("PATCH", path, { projectId: foreignProjectId })).status, 404);

  // Other kinds never take a project.
  assert.equal((await create({ kind: "access", projectId })).status, 400);
  const access = (await (await create({ kind: "access" })).json()) as {
    apiKey: { id: string; projectId: string | null };
  };
  assert.equal(access.apiKey.projectId, null);
  assert.equal(
    (await send("PATCH", `/api/v1/api-keys/${access.apiKey.id}`, { projectId })).status,
    400,
  );

  // Replication: a peer without the column leaves it absent, an unknown project becomes null.
  assert.equal("project_id" in (await sanitizeApiKeyRow({ id: "k" })), false);
  assert.equal((await sanitizeApiKeyRow({ id: "k", project_id: projectId })).project_id, projectId);
  assert.equal((await sanitizeApiKeyRow({ id: "k", project_id: "nope" })).project_id, null);
});
