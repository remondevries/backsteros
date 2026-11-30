import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { eq, isNull } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import { replicationDeadLetters } from "../db/schema.js";
import {
  assertAllowedTestDatabaseUrl,
  assertSqlClientConnectedToTestDatabase,
} from "../services/document-search-live-url.js";
import {
  acknowledgeReplicationDeadLetter,
  retryReplicationDeadLetterById,
} from "../services/core-replication/dead-letters.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

assertAllowedTestDatabaseUrl(process.env.DATABASE_URL ?? "");

before(async () => {
  // Fail closed if URL query or pool somehow landed on another database.
  await assertSqlClientConnectedToTestDatabase(sqlClient);
  // Isolate from leftover open letters in backsteros_test (list limit is 200).
  await db
    .delete(replicationDeadLetters)
    .where(isNull(replicationDeadLetters.resolvedAt));
});

after(async () => {
  await sqlClient.end();
});

test("acknowledgeReplicationDeadLetter resolves without applying", async (context) => {
  const letterId = id("dl");
  const rowId = id("row");
  context.after(async () => {
    await db
      .delete(replicationDeadLetters)
      .where(eq(replicationDeadLetters.id, letterId));
  });

  await db.insert(replicationDeadLetters).values({
    id: letterId,
    tableName: "contacts",
    rowId,
    direction: "pull",
    errorCode: "23505",
    errorMessage: "duplicate email",
    rowPayload: { id: rowId },
    attempts: 3,
    firstSeenAt: new Date(),
    lastSeenAt: new Date(),
    nextRetryAt: new Date(Date.now() + 60_000),
    resolvedAt: null,
  });

  const [before] = await db
    .select({
      id: replicationDeadLetters.id,
      resolvedAt: replicationDeadLetters.resolvedAt,
    })
    .from(replicationDeadLetters)
    .where(eq(replicationDeadLetters.id, letterId))
    .limit(1);
  assert.ok(before);
  assert.equal(before.resolvedAt, null);

  const result = await acknowledgeReplicationDeadLetter(letterId);
  assert.equal(result.status, "acknowledged");

  const [row] = await db
    .select()
    .from(replicationDeadLetters)
    .where(eq(replicationDeadLetters.id, letterId))
    .limit(1);
  assert.ok(row?.resolvedAt);
});

test("retryReplicationDeadLetterById applies even when next retry is in the future", async (context) => {
  const letterId = id("dl");
  const rowId = id("row");
  context.after(async () => {
    await db
      .delete(replicationDeadLetters)
      .where(eq(replicationDeadLetters.id, letterId));
  });

  await db.insert(replicationDeadLetters).values({
    id: letterId,
    tableName: "contacts",
    rowId,
    direction: "push",
    errorCode: "23505",
    errorMessage: "duplicate email",
    rowPayload: { id: rowId },
    attempts: 2,
    firstSeenAt: new Date(),
    lastSeenAt: new Date(),
    nextRetryAt: new Date(Date.now() + 3_600_000),
    resolvedAt: null,
  });

  const failed = await retryReplicationDeadLetterById(letterId, async () => {
    throw new Error("still broken");
  });
  assert.equal(failed.status, "failed");

  const [afterFail] = await db
    .select()
    .from(replicationDeadLetters)
    .where(eq(replicationDeadLetters.id, letterId))
    .limit(1);
  assert.equal(afterFail?.resolvedAt, null);
  assert.equal(afterFail?.attempts, 3);

  const resolved = await retryReplicationDeadLetterById(
    letterId,
    async () => "applied",
  );
  assert.equal(resolved.status, "resolved");

  const [afterOk] = await db
    .select()
    .from(replicationDeadLetters)
    .where(eq(replicationDeadLetters.id, letterId))
    .limit(1);
  assert.ok(afterOk?.resolvedAt);
});

test("retry and acknowledge miss unknown ids", async () => {
  const retry = await retryReplicationDeadLetterById("missing-dl", async () => {
    throw new Error("should not apply");
  });
  assert.equal(retry.status, "not_found");
  const ack = await acknowledgeReplicationDeadLetter("missing-dl");
  assert.equal(ack.status, "not_found");
});
