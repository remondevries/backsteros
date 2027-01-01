import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listTimeEntriesQuerySchema, timeEntrySummaryQuerySchema } from "@backsteros/contracts";
import { drizzle } from "drizzle-orm/pg-proxy";

import { listTimeEntries, summarizeTimeEntries } from "./time-entries.js";
import type { DbExecutor } from "./types.js";

function capture(resolved: Record<string, string> = {}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const proxy = drizzle(async (query, params) => {
    if (query.includes('from "time_entries"')) {
      queries.push({ sql: query, params });
      return { rows: [] };
    }
    for (const [table, id] of Object.entries(resolved)) {
      if (query.includes('from "' + table + '"') && params.includes(id)) {
        return { rows: [["resolved-" + id]] };
      }
    }
    return { rows: [] };
  });
  return { executor: proxy as unknown as DbExecutor, queries };
}

describe("time entry list filters (OS-235)", () => {
  it("filters by task id and task entity type in SQL", async () => {
    const c = capture();
    const query = listTimeEntriesQuerySchema.parse({ taskId: "task-1" });
    await listTimeEntries("ws", query, c.executor);
    const q = c.queries[0]!;
    assert.match(q.sql, /"time_entries"\."entity_type" = \$\d+/);
    assert.match(q.sql, /"time_entries"\."entity_id" = \$\d+/);
    assert.deepEqual(q.params, ["ws", "task", "task-1", 51]);
  });

  it("combines all supported list filters before applying pagination", async () => {
    const c = capture();
    const query = listTimeEntriesQuerySchema.parse({
      taskId: "task-1",
      entityType: "task",
      entityId: "task-2",
      projectId: "project-1",
      actorContactId: "contact-1",
      openOnly: "true",
      from: "2027-01-01T00:00:00Z",
      to: "2027-01-02T00:00:00Z",
      limit: "2",
    });
    await listTimeEntries("ws", query, c.executor);
    const q = c.queries[0]!;
    for (const column of ["workspace_id", "entity_type", "entity_id", "project_id", "actor_contact_id", "started_at"]) {
      assert.ok(q.sql.includes('"time_entries"."' + column + '"'), column);
    }
    assert.match(q.sql, /"time_entries"\."ended_at" is null/);
    assert.match(q.sql, /"time_entries"\."deleted_at" is null/);
    assert.equal(
      (q.sql.match(/"time_entries"\."entity_id" =/g) ?? []).length,
      2,
      "conflicting task and entity filters must intersect",
    );
    assert.deepEqual(q.params, [
      "ws", "task", "task-1", "task", "task-2", "project-1", "contact-1",
      "2027-01-01T00:00:00.000Z", "2027-01-02T00:00:00.000Z", 3,
    ]);
  });

  it("resolves human keys for list and summary filters", async () => {
    const c = capture({ tasks: "OS-1", projects: "OS", contacts: "agent" });
    const query = listTimeEntriesQuerySchema.parse({
      taskId: "OS-1",
      projectId: "OS",
      actorContactId: "agent",
    });
    await listTimeEntries("ws", query, c.executor);
    await summarizeTimeEntries(
      "ws",
      timeEntrySummaryQuerySchema.parse({
        taskId: "OS-1",
        projectId: "OS",
        actorContactId: "agent",
      }),
      c.executor,
    );
    for (const q of c.queries) {
      assert.deepEqual(q.params.slice(0, 5), ["ws", "task", "resolved-OS-1", "resolved-OS", "resolved-agent"]);
    }
    assert.equal(c.queries.length, 2);
  });

  it("rejects empty task filters and keeps unfiltered lists unscoped", async () => {
    assert.equal(listTimeEntriesQuerySchema.safeParse({ taskId: "" }).success, false);
    assert.equal(listTimeEntriesQuerySchema.safeParse({ taskId: "  " }).success, false);
    const c = capture();
    await listTimeEntries("ws", {}, c.executor);
    assert.deepEqual(c.queries[0]!.params, ["ws", 51]);
  });
});
