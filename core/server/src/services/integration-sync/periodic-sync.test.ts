import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  computeSyncBackoffMs,
  createPeriodicSync,
  isCloudCoreRole,
  SYNC_BACKOFF_MAX_MS,
} from "./periodic-sync.js";

type Target = { id: string };

class RateLimited extends Error {}

const silentLog = { info() {}, warn() {}, error() {} };
const busy = new Set<string>();

function makeSync(sync: (target: Target) => Promise<{ summary: string } | null>) {
  const periodic = createPeriodicSync<Target>({
    name: "test-sync",
    intervalEnv: "TEST_SYNC_INTERVAL_MINUTES",
    defaultMinutes: 30,
    keyOf: (target) => target.id,
    listTargets: async () => [{ id: "a" }],
    sync,
    isInFlight: (target) => busy.has(target.id),
    isBackoffError: (error) => error instanceof RateLimited,
  });
  periodic.configureForTests({ log: silentLog, random: () => 0 });
  return periodic;
}

afterEach(() => busy.clear());

describe("periodic sync gating", () => {
  const periodic = makeSync(async () => ({ summary: "" }));

  it("never runs off cloud", () => {
    assert.equal(isCloudCoreRole({ CORE_REPLICATION_ROLE: "local" }), false);
    assert.equal(isCloudCoreRole({}), false);
    assert.equal(periodic.resolveIntervalMinutes({ CORE_REPLICATION_ROLE: "local" }), 0);
    assert.equal(periodic.resolveIntervalMinutes({}), 0);
    const stop = periodic.start({ CORE_REPLICATION_ROLE: "local" });
    stop();
  });

  it("uses the default on cloud, 0 = off, invalid = off", () => {
    assert.equal(periodic.resolveIntervalMinutes({ CORE_REPLICATION_ROLE: "cloud" }), 30);
    assert.equal(periodic.intervalMs({ CORE_REPLICATION_ROLE: " Cloud " }), 30 * 60_000);
    assert.equal(
      periodic.resolveIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
        TEST_SYNC_INTERVAL_MINUTES: "0",
      }),
      0,
    );
    assert.equal(
      periodic.resolveIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
        TEST_SYNC_INTERVAL_MINUTES: "nope",
      }),
      0,
    );
  });

  it("starts once and stops cleanly on cloud", () => {
    const stop = periodic.start({ CORE_REPLICATION_ROLE: "cloud" });
    assert.equal(periodic.start({ CORE_REPLICATION_ROLE: "cloud" }), stop);
    stop();
    periodic.resetForTests();
  });
});

describe("periodic sync backoff + overlap", () => {
  it("doubles backoff from 5 minutes up to the cap", () => {
    assert.equal(computeSyncBackoffMs(1), 5 * 60_000);
    assert.equal(computeSyncBackoffMs(2), 10 * 60_000);
    assert.equal(computeSyncBackoffMs(20), SYNC_BACKOFF_MAX_MS);
  });

  it("skips a target whose sync is already in flight", async () => {
    let calls = 0;
    const periodic = makeSync(async () => {
      calls += 1;
      return { summary: "" };
    });
    busy.add("a");
    assert.equal(await periodic.syncOne({ id: "a" }), "skipped_busy");
    assert.equal(calls, 0);
  });

  it("backs off on backoff errors and skips until expiry", async () => {
    let calls = 0;
    const periodic = makeSync(async () => {
      calls += 1;
      throw new RateLimited("429");
    });
    assert.equal(await periodic.syncOne({ id: "a" }, { now: 0 }), "failed");
    assert.equal(await periodic.syncOne({ id: "a" }, { now: 60_000 }), "skipped_backoff");
    assert.equal(await periodic.syncOne({ id: "a" }, { now: 5 * 60_000 }), "failed");
    assert.equal(calls, 2);
  });

  it("does not back off on ordinary failures", async () => {
    const periodic = makeSync(async () => {
      throw new Error("boom");
    });
    assert.equal(await periodic.syncOne({ id: "a" }, { now: 0 }), "failed");
    assert.equal(await periodic.syncOne({ id: "a" }, { now: 1 }), "failed");
  });

  it("records the last sync time after success", async () => {
    const periodic = makeSync(async () => ({ summary: "ok" }));
    assert.equal(await periodic.syncOne({ id: "a" }, { now: 0 }), "synced");
    assert.equal(periodic.lastSyncedAt("a"), new Date(0).toISOString());
  });

  it("never throws from a tick", async () => {
    const periodic = makeSync(async () => {
      throw new Error("boom");
    });
    assert.deepEqual(await periodic.runTick(), { synced: 0, skipped: 0, failed: 1 });
    periodic.configureForTests({
      listTargets: async () => {
        throw new Error("db down");
      },
    });
    assert.deepEqual(await periodic.runTick(), { synced: 0, skipped: 0, failed: 1 });
  });
});
