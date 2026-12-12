/**
 * OS-214 portal authorContactId: honour before acting-user, org-scoped, no spoof.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  agents,
  apiKeys,
  contacts,
  organizations,
  projects,
  taskComments,
  tasks,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { assertAllowedTestDatabaseUrl } from "../services/document-search-live-url.js";

assertAllowedTestDatabaseUrl(process.env.DATABASE_URL ?? "");

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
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

test("OS-214 portal authorContactId: own org OK + edit/delete; others denied", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const clientOrgId = id("org");
  const otherOrgId = id("org");
  const clientContactId = id("contact");
  const otherOrgContactId = id("contact");
  const remonContactId = id("contact");
  const agentContactId = id("contact");
  const agentKeyId = id("agent-key");
  const portalKeyId = id("portal-key");
  const accessKeyId = id("access-key");
  const taskId = id("task");
  const ticketId = id("ticket");
  const portalSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const accessSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const ownerEmail = `remon-portal-${randomUUID()}@example.test`;

  context.after(async () => {
    await db
      .delete(taskComments)
      .where(eq(taskComments.workspaceId, workspaceId));
    await db.delete(tasks).where(eq(tasks.workspaceId, workspaceId));
    await db.delete(agents).where(eq(agents.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(contacts).where(eq(contacts.workspaceId, workspaceId));
    await db
      .delete(organizations)
      .where(eq(organizations.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: ownerEmail,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Portal author",
    slug: id("portal-author"),
    ownerUserId: userId,
  });
  await db.insert(organizations).values([
    {
      id: clientOrgId,
      workspaceId,
      key: id("client-org"),
      name: "LDP Client",
    },
    {
      id: otherOrgId,
      workspaceId,
      key: id("other-org"),
      name: "Other Client",
    },
  ]);
  await db.insert(contacts).values([
    {
      id: clientContactId,
      workspaceId,
      organizationId: clientOrgId,
      key: id("client"),
      name: "Client Person",
      firstName: "Client",
      lastName: "Person",
      email: "client@ldp.test",
    },
    {
      id: otherOrgContactId,
      workspaceId,
      organizationId: otherOrgId,
      key: id("other"),
      name: "Other Person",
      firstName: "Other",
      lastName: "Person",
      email: "other@else.test",
    },
    {
      id: remonContactId,
      workspaceId,
      key: id("remon"),
      name: "Remon",
      firstName: "Remon",
      lastName: "",
      email: ownerEmail,
    },
    {
      id: agentContactId,
      workspaceId,
      key: id("agent"),
      name: "Ralph",
      firstName: "Ralph",
      lastName: "",
      email: "ralph@agent.test",
    },
  ]);
  await db.insert(apiKeys).values([
    {
      id: portalKeyId,
      workspaceId,
      userId,
      name: "Client Portal",
      prefix: apiKeyLookupPrefix(portalSecret),
      keyHash: hashApiKey(portalSecret),
      scopes: ["tasks:read", "tasks:write", "portal"],
    },
    {
      id: accessKeyId,
      workspaceId,
      userId,
      name: "BacksterDEV-like",
      prefix: apiKeyLookupPrefix(accessSecret),
      keyHash: hashApiKey(accessSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
    },
    {
      id: agentKeyId,
      workspaceId,
      name: "Ralph key",
      prefix: apiKeyLookupPrefix(`sk_agent_${randomUUID().replaceAll("-", "")}`),
      keyHash: hashApiKey(`sk_agent_${randomUUID().replaceAll("-", "")}`),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId: agentContactId,
    },
  ]);
  await db.insert(agents).values({
    id: id("agent"),
    workspaceId,
    contactId: agentContactId,
    apiKeyId: agentKeyId,
    name: "Ralph",
    enabled: true,
    sortOrder: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(tasks).values([
    {
      id: taskId,
      workspaceId,
      number: 21401,
      title: "Portal task",
      status: "todo",
      relatedOrganizationIds: [clientOrgId],
      relatedContactIds: [clientContactId],
    },
    {
      id: ticketId,
      workspaceId,
      number: 21402,
      title: "Portal ticket",
      status: "todo",
      support: true,
      relatedOrganizationIds: [clientOrgId],
      relatedContactIds: [clientContactId],
    },
  ]);

  const okCreate = await json(app, `/api/v1/tasks/${taskId}/comments`, portalSecret, {
    method: "POST",
    body: JSON.stringify({
      body: "Client note",
      authorContactId: clientContactId,
      visibility: "client_visible",
      authorSide: "client",
    }),
  });
  assert.equal(okCreate.status, 201);
  assert.equal(okCreate.body?.authorContactId, clientContactId);
  assert.equal(okCreate.body?.authorUserId ?? null, null);
  const commentId = String(okCreate.body?.id);

  const patched = await json(
    app,
    `/api/v1/tasks/${taskId}/comments/${commentId}?authorContactId=${encodeURIComponent(clientContactId)}`,
    portalSecret,
    {
      method: "PATCH",
      body: JSON.stringify({ body: "Client note edited" }),
    },
  );
  assert.equal(patched.status, 200);
  assert.equal(patched.body?.body, "Client note edited");

  const otherOrg = await json(app, `/api/v1/tasks/${taskId}/comments`, portalSecret, {
    method: "POST",
    body: JSON.stringify({
      body: "spoof other org",
      authorContactId: otherOrgContactId,
    }),
  });
  assert.equal(otherOrg.status, 403);

  const remonDenied = await json(
    app,
    `/api/v1/tasks/${taskId}/comments`,
    portalSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "spoof remon",
        authorContactId: remonContactId,
      }),
    },
  );
  assert.equal(remonDenied.status, 403);

  const agentDenied = await json(
    app,
    `/api/v1/tasks/${taskId}/comments`,
    portalSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "spoof agent",
        authorContactId: agentContactId,
      }),
    },
  );
  assert.equal(agentDenied.status, 403);

  const nonPortal = await json(
    app,
    `/api/v1/tasks/${taskId}/comments`,
    accessSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "access spoof",
        authorContactId: clientContactId,
      }),
    },
  );
  assert.equal(nonPortal.status, 403);

  const syncOk = await json(
    app,
    `/api/v1/tickets/${ticketId}/sync-emails`,
    portalSecret,
    {
      method: "POST",
      body: JSON.stringify({
        backfill: false,
        authorContactId: clientContactId,
      }),
    },
  );
  assert.equal(syncOk.status, 200);

  const syncRemon = await json(
    app,
    `/api/v1/tickets/${ticketId}/sync-emails`,
    portalSecret,
    {
      method: "POST",
      body: JSON.stringify({
        backfill: false,
        authorContactId: remonContactId,
      }),
    },
  );
  assert.equal(syncRemon.status, 403);

  const syncNonPortal = await json(
    app,
    `/api/v1/tickets/${ticketId}/sync-emails`,
    accessSecret,
    {
      method: "POST",
      body: JSON.stringify({
        backfill: false,
        authorContactId: clientContactId,
      }),
    },
  );
  assert.equal(syncNonPortal.status, 403);

  const deleted = await json(
    app,
    `/api/v1/tasks/${taskId}/comments/${commentId}?authorContactId=${encodeURIComponent(clientContactId)}`,
    portalSecret,
    { method: "DELETE" },
  );
  assert.equal(deleted.status, 204);
});

test("OS-214 portal authorContactId: project organisation counts without relatedOrganisationIds", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const clientOrgId = id("org");
  const clientContactId = id("contact");
  const projectId = id("project");
  const taskId = id("task");
  const portalKeyId = id("portal-key");
  const portalSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const ownerEmail = `remon-portal-project-${randomUUID()}@example.test`;

  context.after(async () => {
    await db
      .delete(taskComments)
      .where(eq(taskComments.workspaceId, workspaceId));
    await db.delete(tasks).where(eq(tasks.workspaceId, workspaceId));
    await db.delete(projects).where(eq(projects.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(contacts).where(eq(contacts.workspaceId, workspaceId));
    await db
      .delete(organizations)
      .where(eq(organizations.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: ownerEmail,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Portal project author",
    slug: id("portal-project-author"),
    ownerUserId: userId,
  });
  await db.insert(organizations).values({
    id: clientOrgId,
    workspaceId,
    key: id("client-org"),
    name: "Project Client Org",
  });
  await db.insert(contacts).values({
    id: clientContactId,
    workspaceId,
    organizationId: clientOrgId,
    key: id("client"),
    name: "Client Person",
    firstName: "Client",
    lastName: "Person",
    email: "client-project@ldp.test",
  });
  await db.insert(apiKeys).values({
    id: portalKeyId,
    workspaceId,
    userId,
    name: "Client Portal",
    prefix: apiKeyLookupPrefix(portalSecret),
    keyHash: hashApiKey(portalSecret),
    scopes: ["tasks:read", "tasks:write", "portal"],
  });
  await db.insert(projects).values({
    id: projectId,
    workspaceId,
    key: "NOB",
    name: "Client codebase",
    type: "codebase",
    organizationId: clientOrgId,
  });
  await db.insert(tasks).values({
    id: taskId,
    workspaceId,
    projectId,
    number: 21403,
    title: "Project-org only task",
    status: "todo",
    relatedOrganizationIds: [],
    relatedContactIds: [],
  });

  const okCreate = await json(app, `/api/v1/tasks/${taskId}/comments`, portalSecret, {
    method: "POST",
    body: JSON.stringify({
      body: "Client note via project org",
      authorContactId: clientContactId,
      visibility: "client_visible",
      authorSide: "client",
    }),
  });
  assert.equal(okCreate.status, 201);
  assert.equal(okCreate.body?.authorContactId, clientContactId);
  assert.equal(okCreate.body?.authorName, "Client Person");
});
