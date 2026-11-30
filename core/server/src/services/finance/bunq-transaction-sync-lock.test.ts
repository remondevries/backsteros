import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  isBunqTransactionSyncInFlight,
  releaseBunqTransactionSyncLock,
  resetBunqTransactionSyncLocksForTests,
  tryAcquireBunqTransactionSyncLock,
} from "./bunq-transaction-sync-lock.js";

afterEach(() => {
  resetBunqTransactionSyncLocksForTests();
});

describe("bunq transaction sync lock", () => {
  it("allows only one holder per bank account", () => {
    assert.equal(tryAcquireBunqTransactionSyncLock("ba_1"), true);
    assert.equal(isBunqTransactionSyncInFlight("ba_1"), true);
    assert.equal(tryAcquireBunqTransactionSyncLock("ba_1"), false);
    assert.equal(tryAcquireBunqTransactionSyncLock("ba_2"), true);
    releaseBunqTransactionSyncLock("ba_1");
    assert.equal(isBunqTransactionSyncInFlight("ba_1"), false);
    assert.equal(tryAcquireBunqTransactionSyncLock("ba_1"), true);
  });
});
