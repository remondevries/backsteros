import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

// The module graph loads db — set before dynamic import.
process.env.DATABASE_URL ??=
  "postgres://backsteros:backsteros@127.0.0.1:5433/backsteros_test";

const {
  peerTimestampTarget,
  readLocalEntityUpdatedAt,
  stampPeerEntityUpdatedAt,
} = await import("./sync-event-replication.js");
const { SYNC_ENTITIES } = await import("../../lib/sync-constants.js");
const { replicatedTablesForEntity } = await import("./entity-tables.js");
const { shouldSkipPeerEventAsStale } = await import(
  "./peer-sync-event-apply.js"
);

const dialect = new PgDialect();
const localTime = "2026-12-30T12:00:00.000Z";
const eventTime = new Date("2026-12-22T06:02:25.947Z");

function fakeExecutor() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const executor = {
    async execute(query: SQL) {
      const q = dialect.sqlToQuery(query);
      queries.push({ sql: q.sql, params: q.params });
      if (q.sql.includes("information_schema.columns")) {
        const table = q.params[0];
        if (table === "mentions") {
          return [{ column_name: "id" }, { column_name: "workspace_id" }];
        }
        if (table === "workspace_settings") {
          return [
            { column_name: "workspace_id" },
            { column_name: "updated_at" },
          ];
        }
        return [
          { column_name: "id" },
          { column_name: "workspace_id" },
          { column_name: "updated_at" },
        ];
      }
      if (q.sql.startsWith("SELECT updated_at")) {
        return q.params[1] === "missing"
          ? []
          : [{ updated_at: localTime }];
      }
      return [];
    },
  };
  return { queries, executor };
}

describe("peer replay timestamps for every replicated entity", () => {
  it("reads and stamps the primary table of every timestamped sync entity", async () => {
    const { queries, executor } = fakeExecutor();
    for (const entity of SYNC_ENTITIES) {
      queries.length = 0;
      const local = await readLocalEntityUpdatedAt(
        "ws1",
        entity,
        "row1",
        executor,
      );
      await stampPeerEntityUpdatedAt(
        "ws1",
        entity,
        "row1",
        eventTime,
        executor,
      );
      if (entity === "mention") {
        assert.equal(local, null);
        assert.equal(
          queries.some((q) => q.sql.startsWith("UPDATE")),
          false,
        );
        continue;
      }
      assert.equal(local?.toISOString(), localTime, entity);
      assert.equal(shouldSkipPeerEventAsStale(eventTime, local), true, entity);
      assert.equal(
        shouldSkipPeerEventAsStale(new Date(localTime), local),
        false,
        entity,
      );
      const update = queries.find((q) => q.sql.startsWith("UPDATE"));
      assert.ok(update, entity);
      const table = (await peerTimestampTarget(entity, executor))!.table;
      assert.ok(replicatedTablesForEntity(entity).includes(table as never));
      if (entity === "workspace_setting") {
        assert.equal(table, "workspace_settings");
        assert.deepEqual(update.params, [eventTime.toISOString(), "ws1", "ws1"]);
        assert.ok(update.sql.includes('"workspace_id" = $3'));
      } else {
        assert.equal(
          update.sql,
          'UPDATE "' +
            table +
            '" SET updated_at = $1::timestamptz WHERE workspace_id = $2 AND "id" = $3',
        );
        assert.deepEqual(update.params, [
          eventTime.toISOString(),
          "ws1",
          "row1",
        ]);
      }
    }
  });

  it("chooses the entity's own table when an entity replicates several tables", async () => {
    const { executor } = fakeExecutor();
    assert.equal(
      (await peerTimestampTarget("meeting", executor))?.table,
      "meetings",
    );
    assert.equal(
      (await peerTimestampTarget("financial_transaction", executor))?.table,
      "financial_transactions",
    );
    assert.equal(
      (await peerTimestampTarget("crm_activity", executor))?.table,
      "crm_activities",
    );
    assert.equal(
      (await peerTimestampTarget("api_key", executor))?.table,
      "api_keys",
    );
  });

  it("returns null for a missing row and caches column discovery", async () => {
    const { queries, executor } = fakeExecutor();
    await readLocalEntityUpdatedAt("ws1", "document", "row1", executor);
    queries.length = 0;
    assert.equal(
      await readLocalEntityUpdatedAt("ws1", "document", "missing", executor),
      null,
    );
    assert.equal(queries.length, 1);
  });
});
