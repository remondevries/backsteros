/**
 * OS-214 Firm path: Remon session key may send authorContactId = Remon's
 * contact; non-owner Access keys cannot.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  contacts,
  taskComments,
  tasks,
  users,
  workspaces,
} from "../db/schema.js";
import {
  reloadRemonSessionApiKeyIdsFromEnv,
  setRemonSessionApiKeyIdsForTests,
} from "../lib/acting-user.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import {
  assertAllowedTestDatabaseUrl,
} from "../services/document-search-live-url.js";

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

test("OS-214 Firm session key may stamp Remon authorContactId; Access cannot", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const remonContactId = id("contact");
  const otherContactId = id("contact");
  // Mimic live Firm key id shape (allowlisted as Remon session for this test).
  const firmKeyId = "1qVj6sVm5u_hG54LTZhy-test";
  const accessKeyId = id("access-key");
  const firmSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const accessSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const ownerEmail = `remon-firm-${randomUUID()}@example.test`;
  const taskId = id("task");

  context.after(async () => {
    await db
      .delete(taskComments)
      .where(eq(taskComments.workspaceId, workspaceId));
    await db.delete(tasks).where(eq(tasks.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(contacts).where(eq(contacts.workspaceId, workspaceId));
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
    name: "Firm author",
    slug: id("firm-author"),
    ownerUserId: userId,
  });
  await db.insert(contacts).values([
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
      id: otherContactId,
      workspaceId,
      key: id("other"),
      name: "Client",
      firstName: "Client",
      lastName: "",
      email: "client@other.test",
    },
  ]);
  await db.insert(apiKeys).values([
    {
      id: firmKeyId,
      workspaceId,
      userId,
      name: "Firm",
      prefix: apiKeyLookupPrefix(firmSecret),
      keyHash: hashApiKey(firmSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId: null,
    },
    {
      id: accessKeyId,
      workspaceId,
      userId,
      name: "BacksterDEV-like",
      prefix: apiKeyLookupPrefix(accessSecret),
      keyHash: hashApiKey(accessSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId: null,
    },
  ]);
  await db.insert(tasks).values({
    id: taskId,
    workspaceId,
    number: 21410,
    title: "Firm comment task",
    status: "todo",
  });

  setRemonSessionApiKeyIdsForTests([firmKeyId]);

  const firmOk = await json(app, `/api/v1/tasks/${taskId}/comments`, firmSecret, {
    method: "POST",
    body: JSON.stringify({
      body: "Firm note as Remon",
      authorContactId: remonContactId,
      visibility: "internal",
    }),
  });
  assert.equal(firmOk.status, 201, JSON.stringify(firmOk.body));
  assert.equal(firmOk.body?.authorContactId, remonContactId);

  const firmSpoof = await json(
    app,
    `/api/v1/tasks/${taskId}/comments`,
    firmSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "Firm cannot be client",
        authorContactId: otherContactId,
      }),
    },
  );
  assert.equal(firmSpoof.status, 403);

  const accessDenied = await json(
    app,
    `/api/v1/tasks/${taskId}/comments`,
    accessSecret,
    {
      method: "POST",
      body: JSON.stringify({
        body: "Access spoof Remon",
        authorContactId: remonContactId,
      }),
    },
  );
  assert.equal(accessDenied.status, 403);
});
