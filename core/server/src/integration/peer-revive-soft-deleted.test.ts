/**
 * Peer upserts for rows this core soft-deleted: revive when the peer's write
 * is newer than the local delete, skip when the local delete is newer. Either
 * way the ordered sync-events feed moves on (no primary key clash).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import { crmGroupMembers, crmGroups, mutationReceipts, organizations, users, workspaces } from "../db/schema.js";
import { applyPeerSyncEvent } from "../services/core-replication/sync-event-replication.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";
process.env.CORE_REPLICATION_RECONCILE = "0";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
  await sqlClient.end();
});

test("peer group-member upsert revives an older local delete and skips a newer one", async () => {
  const userId = id("user");
  const workspaceId = id("workspace");
  const groupId = id("group");
  const orgId = id("org");
  const olderDeleteId = id("member");
  const newerDeleteId = id("member");

  await db.insert(users).values({ id: userId, clerkId: id("clerk"), email: `${userId}@example.test` });
  await db.insert(workspaces).values({ id: workspaceId, name: "Peer revive WS", slug: id("peer-revive"), ownerUserId: userId });
  await db.insert(crmGroups).values({ id: groupId, workspaceId, name: "Clients" });
  await db.insert(organizations).values({ id: orgId, workspaceId, key: `ORG${randomUUID().slice(0, 6)}`, name: "Acme" });

  const eventAt = new Date("2026-12-19T17:52:00Z");
  const member = (memberId: string, deletedAt: Date) => ({
    id: memberId,
    workspaceId,
    groupId,
    subjectType: "organization",
    subjectId: orgId,
    createdAt: new Date("2026-11-01T10:00:00Z"),
    updatedAt: deletedAt,
    deletedAt,
  });
  const upsert = (memberId: string, cursor: number) =>
    applyPeerSyncEvent(workspaceId, {
      cursor,
      mutationId: id("mut"),
      deviceId: "peer-test",
      entity: "crm_group_member",
      entityId: memberId,
      operation: "upsert",
      payload: {
        id: memberId,
        group_id: groupId,
        subject_type: "organization",
        subject_id: orgId,
        updated_at: eventAt.toISOString(),
      },
      createdAt: eventAt,
    });

  try {
    await db.insert(crmGroupMembers).values([
      member(olderDeleteId, new Date("2026-12-02T15:40:40Z")),
      member(newerDeleteId, new Date("2026-12-19T18:30:00Z")),
    ]);

    assert.equal(await upsert(olderDeleteId, 48530), "applied");
    const [revived] = await db.select().from(crmGroupMembers).where(eq(crmGroupMembers.id, olderDeleteId));
    assert.equal(revived?.deletedAt, null, "older local delete revived");

    assert.equal(await upsert(newerDeleteId, 48531), "skipped");
    const [kept] = await db.select().from(crmGroupMembers).where(eq(crmGroupMembers.id, newerDeleteId));
    assert.ok(kept?.deletedAt, "newer local delete stays");
  } finally {
    await db.delete(mutationReceipts).where(eq(mutationReceipts.workspaceId, workspaceId));
    await db.delete(crmGroupMembers).where(eq(crmGroupMembers.workspaceId, workspaceId));
    await db.delete(crmGroups).where(eq(crmGroups.workspaceId, workspaceId));
    await db.delete(organizations).where(eq(organizations.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  }
});
