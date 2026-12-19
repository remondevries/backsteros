/**
 * A peer upsert for a document this core soft-deleted must revive and update
 * that row, not try to insert it again (duplicate primary key) and block the
 * ordered sync-events feed.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import {
  documents,
  entityCounters,
  mutationReceipts,
  projects,
  users,
  workspaces,
} from "../db/schema.js";
import { applyPeerSyncEvent } from "../services/core-replication/sync-event-replication.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";
process.env.CORE_REPLICATION_RECONCILE = "0";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
  await sqlClient.end();
});

test("peer document upsert revives a locally soft-deleted document", async () => {
  const userId = id("user");
  const workspaceId = id("workspace");
  const projectId = id("project");
  const documentId = id("doc");

  await db.insert(users).values({ id: userId, clerkId: id("clerk"), email: `${userId}@example.test` });
  await db.insert(workspaces).values({ id: workspaceId, name: "Peer doc WS", slug: id("peer-doc"), ownerUserId: userId });
  await db.insert(projects).values({ id: projectId, workspaceId, key: "PDR", name: "Peer doc project", type: "general" });

  try {
    const deletedAt = new Date("2026-11-26T10:58:48Z");
    await db.insert(documents).values({
      id: documentId,
      workspaceId,
      type: "project",
      projectId,
      path: "letters/ltr-004.md",
      title: "Old letter",
      storageKey: "Projects/PDR/Documents/letters/ltr-004.md",
      createdAt: new Date("2026-11-20T09:00:00Z"),
      updatedAt: deletedAt,
      deletedAt,
    });

    const eventUpdatedAt = new Date("2026-12-19T16:33:57Z");
    const result = await applyPeerSyncEvent(workspaceId, {
      cursor: 47397,
      mutationId: id("mut"),
      deviceId: "peer-test",
      entity: "document",
      entityId: documentId,
      operation: "upsert",
      payload: {
        id: documentId,
        type: "project",
        project_id: projectId,
        kind: "document",
        path: "letters/ltr-004.md",
        title: "Letter from the cloud",
        updated_at: eventUpdatedAt.toISOString(),
      },
      createdAt: eventUpdatedAt,
    });
    assert.equal(result, "applied");

    const rows = await db.select().from(documents).where(eq(documents.id, documentId));
    assert.equal(rows.length, 1, "no second row");
    assert.equal(rows[0]?.deletedAt, null, "revived");
    assert.equal(rows[0]?.title, "Letter from the cloud");
  } finally {
    await db.delete(mutationReceipts).where(eq(mutationReceipts.workspaceId, workspaceId));
    await db.delete(documents).where(eq(documents.workspaceId, workspaceId));
    await db.delete(entityCounters).where(eq(entityCounters.workspaceId, workspaceId));
    await db.delete(projects).where(eq(projects.id, projectId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  }
});

test("peer document path move applies when another local row still holds the path", async () => {
  const userId = id("user");
  const workspaceId = id("workspace");
  const projectId = id("project");
  const movingId = id("doc");
  const staleId = id("doc");

  await db.insert(users).values({ id: userId, clerkId: id("clerk"), email: `${userId}@example.test` });
  await db.insert(workspaces).values({ id: workspaceId, name: "Peer path WS", slug: id("peer-path"), ownerUserId: userId });
  await db.insert(projects).values({ id: projectId, workspaceId, key: "PPM", name: "Peer path project", type: "general" });

  try {
    const base = { workspaceId, type: "project", projectId, createdAt: new Date("2026-11-20T09:00:00Z"), updatedAt: new Date("2026-11-26T10:00:00Z") };
    await db.insert(documents).values([
      { ...base, id: movingId, path: "letters/ltr-009.md", title: "Letter 9", storageKey: "Projects/PPM/Documents/letters/ltr-009.md" },
      // Renamed or removed on the other core; that change has not landed here.
      { ...base, id: staleId, path: "letters/ltr-009-nl.md", title: "Letter 9 NL", storageKey: "Projects/PPM/Documents/letters/ltr-009-nl.md" },
    ]);

    const eventUpdatedAt = new Date("2026-12-19T17:20:00Z");
    const result = await applyPeerSyncEvent(workspaceId, {
      cursor: 47549,
      mutationId: id("mut"),
      deviceId: "peer-test",
      entity: "document",
      entityId: movingId,
      operation: "upsert",
      payload: {
        id: movingId,
        type: "project",
        project_id: projectId,
        kind: "document",
        path: "letters/ltr-009-nl.md",
        title: "Letter 9",
        updated_at: eventUpdatedAt.toISOString(),
      },
      createdAt: eventUpdatedAt,
    });
    assert.equal(result, "applied");

    const [moved] = await db.select().from(documents).where(eq(documents.id, movingId));
    assert.equal(moved?.path, "letters/ltr-009-nl.md");
    assert.equal(moved?.storageKey, "Projects/PPM/Documents/letters/ltr-009.md", "stored file untouched");
  } finally {
    await db.delete(mutationReceipts).where(eq(mutationReceipts.workspaceId, workspaceId));
    await db.delete(documents).where(eq(documents.workspaceId, workspaceId));
    await db.delete(entityCounters).where(eq(entityCounters.workspaceId, workspaceId));
    await db.delete(projects).where(eq(projects.id, projectId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  }
});
