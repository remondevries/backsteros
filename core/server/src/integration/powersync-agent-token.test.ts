import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { decodeJwt } from "jose";
import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeys,
  contacts,
  emailThreadComments,
  emailThreads,
  users,
  workspaces,
} from "../db/schema.js";
import {
  agentActorUserIdForContact,
  ensureAgentActorUserIdForContact,
} from "../lib/acting-user.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { isLiveBacksterosDatabaseUrl } from "../services/document-search-live-url.js";

if (isLiveBacksterosDatabaseUrl(process.env.DATABASE_URL ?? "")) {
  throw new Error(
    "Refusing to run powersync-agent-token integration against live database `backsteros`.",
  );
}

// Token mint requires these; default for Docker test runs that only load integration.env.
process.env.POWERSYNC_JWT_SECRET ??=
  "test-powersync-jwt-secret-os213-do-not-use-live";
process.env.POWERSYNC_AUDIENCE ??= "backsteros-powersync";
process.env.POWERSYNC_URL ??= "http://127.0.0.1:6001";

const rowId = () => randomUUID().replaceAll("-", "").slice(0, 21);

test("OS-213 agent key PowerSync token + write use contact actor, not Remon", async (context) => {
  const app = createApp();
  const remonUserId = rowId();
  const workspaceId = rowId();
  const contactId = rowId();
  const agentKeyId = rowId();
  const agentSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const remonSecret = `sk_live_${randomUUID().replaceAll("-", "")}`;

  await db.insert(users).values({
    id: remonUserId,
    clerkId: `clerk-${remonUserId}`,
    email: `remon-${remonUserId}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "agent-token",
    slug: `agent-token-${rowId()}`,
    ownerUserId: remonUserId,
  });
  await db.insert(contacts).values({
    id: contactId,
    workspaceId,
    key: `AG${rowId().slice(0, 6)}`,
    name: "Agent Persona",
    firstName: "Agent",
    lastName: "Persona",
    email: `agent-${contactId}@example.test`,
  });
  await db.insert(apiKeys).values([
    {
      id: rowId(),
      workspaceId,
      userId: remonUserId,
      name: "Remon Access",
      prefix: apiKeyLookupPrefix(remonSecret),
      keyHash: hashApiKey(remonSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId: null,
    },
    {
      id: agentKeyId,
      workspaceId,
      userId: remonUserId,
      name: "Cursor Agent",
      prefix: apiKeyLookupPrefix(agentSecret),
      keyHash: hashApiKey(agentSecret),
      scopes: [...AGENT_API_KEY_SCOPES],
      contactId,
    },
  ]);

  const expectedActorId = agentActorUserIdForContact(contactId);
  context.after(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, remonUserId));
    await db.delete(users).where(eq(users.id, expectedActorId));
    await sqlClient.end();
  });

  // 1) Real agent key auth → mint PowerSync token.
  const tokenRes = await app.request("/api/v1/powersync/token", {
    method: "GET",
    headers: { authorization: `Bearer ${agentSecret}` },
  });
  const tokenText = await tokenRes.text();
  assert.equal(tokenRes.status, 200, tokenText);
  const tokenBody = JSON.parse(tokenText) as { token?: string };
  assert.ok(tokenBody.token);
  const claims = decodeJwt(tokenBody.token!);
  assert.equal(claims.workspace_id, workspaceId);
  assert.equal(claims.user_id, expectedActorId);
  assert.notEqual(claims.user_id, remonUserId);
  assert.equal(claims.contact_id, contactId);
  // Server-resolved scopes only — client cannot widen the minted JWT.
  assert.ok(Array.isArray(claims.scopes));
  assert.deepEqual(
    [...(claims.scopes as string[])].sort(),
    [...AGENT_API_KEY_SCOPES].sort(),
  );
  assert.equal(
    (claims.scopes as string[]).includes("settings:admin"),
    false,
  );

  // Same contact → same actor (rotation-safe).
  const again = await ensureAgentActorUserIdForContact({
    contactId,
    displayName: "Cursor Agent rotated",
  });
  assert.equal(again, expectedActorId);

  // Seed a Remon-owned email comment; agent write via JWT must not own it.
  const threadId = rowId();
  const remonCommentId = rowId();
  const now = new Date();
  await db.insert(emailThreads).values({
    id: threadId,
    workspaceId,
    inboxId: "inbox",
    threadKey: "thr-agent-token",
    number: 1,
    status: "triage",
    priority: 0,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(emailThreadComments).values({
    id: remonCommentId,
    workspaceId,
    emailThreadId: threadId,
    body: "remon note",
    author: "user",
    authorUserId: remonUserId,
    createdAt: now,
    updatedAt: now,
  });

  // 2) Use the minted JWT (not the API key) against /powersync/write.
  const writeRes = await app.request("/api/v1/powersync/write", {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      device_id: `device-${randomUUID()}`,
      mutation_id: `agent-hijack-${randomUUID()}`,
      batch: [
        {
          table: "email_thread_comments",
          op: "PATCH",
          id: remonCommentId,
          data: { body: "agent rewrite" },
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
      (row) => row.reason === "EMAIL_THREAD_COMMENT_NOT_OWNED",
    ),
  );
  const [still] = await db
    .select()
    .from(emailThreadComments)
    .where(eq(emailThreadComments.id, remonCommentId));
  assert.equal(still?.body, "remon note");
});
