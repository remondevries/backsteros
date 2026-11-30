import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  isGoogleCalendarSyncInFlight,
  releaseGoogleCalendarSyncLock,
  resetGoogleCalendarSyncLocksForTests,
  tryAcquireGoogleCalendarSyncLock,
} from "./google-calendar-sync-lock.js";

afterEach(() => {
  resetGoogleCalendarSyncLocksForTests();
});

describe("google calendar sync lock", () => {
  it("prevents overlapping acquires for the same workspace", () => {
    assert.equal(tryAcquireGoogleCalendarSyncLock("ws_1"), true);
    assert.equal(isGoogleCalendarSyncInFlight("ws_1"), true);
    assert.equal(tryAcquireGoogleCalendarSyncLock("ws_1"), false);
    releaseGoogleCalendarSyncLock("ws_1");
    assert.equal(tryAcquireGoogleCalendarSyncLock("ws_1"), true);
  });

  it("allows different workspaces in parallel", () => {
    assert.equal(tryAcquireGoogleCalendarSyncLock("ws_a"), true);
    assert.equal(tryAcquireGoogleCalendarSyncLock("ws_b"), true);
  });
});
