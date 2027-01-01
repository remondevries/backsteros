import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createTableExistsCache } from "./table-exists-cache.js";

function setup(tables: string[]) {
  const live = new Set(tables);
  const lookups: string[] = [];
  let time = 0;
  const exists = createTableExistsCache(
    async (name) => {
      lookups.push(name);
      return live.has(name);
    },
    { ttlMs: 1000, now: () => time },
  );
  return { live, lookups, exists, advance: (ms: number) => { time += ms; } };
}

describe("table exists cache", () => {
  it("looks up an existing table once within the TTL", async () => {
    const t = setup(["tasks", "projects"]);
    assert.equal(await t.exists("tasks"), true);
    t.advance(999);
    assert.equal(await t.exists("tasks"), true);
    assert.equal(await t.exists("projects"), true);
    assert.deepEqual(t.lookups, ["tasks", "projects"]);
  });

  it("sees a table added after a missing answer right away", async () => {
    const t = setup([]);
    assert.equal(await t.exists("tasks"), false);
    t.live.add("tasks");
    assert.equal(await t.exists("tasks"), true);
  });

  it("notices a dropped table once the TTL has passed", async () => {
    const t = setup(["tasks"]);
    assert.equal(await t.exists("tasks"), true);
    t.live.delete("tasks");
    t.advance(1000);
    assert.equal(await t.exists("tasks"), false);
    assert.equal(await t.exists("tasks"), false);
    assert.equal(t.lookups.length, 3);
  });

  it("does not remember a failed lookup", async () => {
    let calls = 0;
    const exists = createTableExistsCache(async () => {
      calls += 1;
      if (calls === 1) throw new Error("connection lost");
      return true;
    });
    await assert.rejects(exists("tasks"), /connection lost/);
    assert.equal(await exists("tasks"), true);
  });
});
