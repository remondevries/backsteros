import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import { contacts, emailThreads } from "../db/schema.js";
import { isLiveBacksterosDatabaseUrl } from "../services/document-search-live-url.js";
import {
  listEmailThreadListMetaMap,
  updateEmailThreadMetadata,
} from "../services/email-threads.js";
import { buildEmailThreadRestPayload } from "../services/rest-leader-write.js";
import { applySyncChange } from "../services/sync/apply-sync-change.js";
import { emailThreadSnapshot } from "../services/sync/snapshots.js";
import { createTaskLabel, deleteTaskLabel } from "../services/task-labels.js";
import { createTestWorkspace } from "./test-workspace.js";

if (isLiveBacksterosDatabaseUrl(process.env.DATABASE_URL ?? "")) {
  throw new Error(
    "Refusing to run against live database `backsteros`. Use backsteros_test via pnpm test:integration.",
  );
}

test("email threads store labels and related contacts", async (context) => {
  const ws = await createTestWorkspace("email-labels");
  context.after(async () => {
    await ws.cleanup();
    await sqlClient.end();
  });
  const workspaceId = ws.workspaceId;
  const contactId = randomUUID();
  await db.insert(contacts).values({
    id: contactId,
    workspaceId,
    number: 1,
    key: "ANN",
    name: "Ann",
    firstName: "Ann",
  });
  const label = await createTaskLabel(workspaceId, { name: "Urgent mail" });
  assert.ok(label);

  const inbox = "inbox";
  const key = "draft:d-1";
  const update = (patch: Parameters<typeof updateEmailThreadMetadata>[3]) =>
    updateEmailThreadMetadata(workspaceId, inbox, key, patch);
  const rowOf = async (id: string) =>
    (await db.select().from(emailThreads).where(eq(emailThreads.id, id)))[0]!;

  const created = await update({ status: "concept" });
  assert.ok(created);
  assert.deepEqual(created.labelIds, []);
  assert.equal(created.relatedContactIds, null, "never chosen");

  const saved = await update({
    labelIds: [label.id, label.id],
    relatedContactIds: [contactId],
  });
  assert.deepEqual(saved?.labelIds, [label.id]);
  assert.deepEqual(saved?.relatedContactIds, [contactId]);

  const other = await update({ priority: 2 });
  assert.deepEqual(other?.labelIds, [label.id], "other edits keep labels");
  const listed = (await listEmailThreadListMetaMap(workspaceId)).get(
    `${inbox}\0${key}`,
  );
  assert.deepEqual(listed?.labelIds, [label.id]);
  assert.deepEqual(listed?.relatedContactIds, [contactId]);

  await assert.rejects(update({ labelIds: ["nope"] }), /TASK_LABEL_NOT_FOUND/);
  await assert.rejects(
    update({ relatedContactIds: ["nope"] }),
    /RELATED_CONTACT_NOT_FOUND/,
  );

  // Leader payloads and snapshots carry JSON text; both must apply unchanged.
  const apply = (payload: Record<string, unknown>) =>
    applySyncChange(workspaceId, {
      entity: "email_thread",
      entity_id: created.id,
      operation: "upsert",
      payload,
    } as unknown as Parameters<typeof applySyncChange>[1]);
  await apply(
    buildEmailThreadRestPayload(created.id, inbox, key, {
      labelIds: [],
      relatedContactIds: [],
    }),
  );
  assert.deepEqual((await rowOf(created.id)).labelIds, []);
  assert.deepEqual((await rowOf(created.id)).relatedContactIds, [], "cleared");

  await update({ labelIds: [label.id], relatedContactIds: null });
  const snapshot = emailThreadSnapshot(await rowOf(created.id));
  await update({ labelIds: [], relatedContactIds: [contactId] });
  await apply(snapshot);
  assert.deepEqual((await rowOf(created.id)).labelIds, [label.id]);
  assert.equal((await rowOf(created.id)).relatedContactIds, null);

  await deleteTaskLabel(workspaceId, label.id);
  assert.deepEqual((await rowOf(created.id)).labelIds, [], "label deleted");
});
