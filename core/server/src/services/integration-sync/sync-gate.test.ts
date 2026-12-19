import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createSyncGate } from "./sync-gate.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("integration sync gate", () => {
  it("runs immediately when idle and tracks in-flight state", async () => {
    const gate = createSyncGate();
    const d = deferred<string>();
    const run = gate.run("acct", () => d.promise);
    assert.equal(gate.isInFlight("acct"), true);
    d.resolve("done");
    assert.equal(await run, "done");
    assert.equal(gate.isInFlight("acct"), false);
  });

  it("collapses triggers that arrive mid-run into one rerun sharing its result", async () => {
    const gate = createSyncGate();
    const first = deferred<number>();
    let calls = 0;
    const a = gate.run("acct", async () => {
      calls += 1;
      return first.promise;
    });
    const b = gate.run("acct", async () => {
      calls += 1;
      return 2;
    });
    const c = gate.run("acct", async () => {
      calls += 1;
      return 3;
    });
    first.resolve(1);
    assert.equal(await a, 1);
    assert.equal(await b, 2);
    assert.equal(await c, 2);
    assert.equal(calls, 2);
  });

  it("keeps keys independent", async () => {
    const gate = createSyncGate();
    const d = deferred<string>();
    const a = gate.run("a", () => d.promise);
    assert.equal(await gate.run("b", async () => "b"), "b");
    d.resolve("a");
    assert.equal(await a, "a");
  });

  it("propagates errors to the caller and still runs the queued rerun", async () => {
    const gate = createSyncGate();
    const d = deferred<void>();
    const failing = gate.run("acct", async () => {
      await d.promise;
      throw new Error("boom");
    });
    const rerun = gate.run("acct", async () => "ok");
    d.resolve();
    await assert.rejects(failing, /boom/);
    assert.equal(await rerun, "ok");
    assert.equal(gate.isInFlight("acct"), false);
  });

  it("rejects an empty key", async () => {
    await assert.rejects(createSyncGate().run("  ", async () => 1), /key/);
  });
});
