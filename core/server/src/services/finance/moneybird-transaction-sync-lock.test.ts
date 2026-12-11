import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  isMoneybirdTransactionSyncInFlight,
  releaseMoneybirdTransactionSyncLock,
  resetMoneybirdTransactionSyncLocksForTests,
  tryAcquireMoneybirdTransactionSyncLock,
} from "./moneybird-transaction-sync-lock.js";

afterEach(() => {
  resetMoneybirdTransactionSyncLocksForTests();
});

describe("moneybird transaction sync lock", () => {
  it("acquires once, rejects overlap, releases for reuse", () => {
    assert.equal(tryAcquireMoneybirdTransactionSyncLock("ba_1"), true);
    assert.equal(isMoneybirdTransactionSyncInFlight("ba_1"), true);
    assert.equal(tryAcquireMoneybirdTransactionSyncLock("ba_1"), false);
    assert.equal(tryAcquireMoneybirdTransactionSyncLock("ba_2"), true);
    releaseMoneybirdTransactionSyncLock("ba_1");
    assert.equal(isMoneybirdTransactionSyncInFlight("ba_1"), false);
    assert.equal(tryAcquireMoneybirdTransactionSyncLock("ba_1"), true);
  });
});
