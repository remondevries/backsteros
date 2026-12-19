import assert from "node:assert/strict";
import test from "node:test";

import {
  formatSyncEventPullPendingSummary,
  hasSyncEventPullPendingState,
  isSyncEventPullPendingCoveredByAck,
  shouldPauseSyncEventPullForPendingState,
  toSyncEventPullPendingAck,
} from "./sync-event-pull-pending";

test("OS-82 dead letters and local-only rows never pause pull", () => {
  assert.equal(
    hasSyncEventPullPendingState({
      unpushedRowCount: 0,
      openDeadLetterCount: 0,
      localOnlyRowCount: 0,
    }),
    false,
  );
  assert.equal(
    hasSyncEventPullPendingState({
      unpushedRowCount: 0,
      openDeadLetterCount: 54,
      localOnlyRowCount: 27,
    }),
    false,
  );
});

test("OS-82 ack covers shown unpushed count; more unpushed re-pauses", () => {
  const shown = {
    unpushedRowCount: 2,
    openDeadLetterCount: 1,
    localOnlyRowCount: 0,
  };
  const ack = toSyncEventPullPendingAck(shown);
  assert.equal(shouldPauseSyncEventPullForPendingState(shown, null), true);
  assert.equal(shouldPauseSyncEventPullForPendingState(shown, ack), false);
  assert.equal(isSyncEventPullPendingCoveredByAck(shown, ack), true);
  assert.equal(
    shouldPauseSyncEventPullForPendingState(
      { unpushedRowCount: 2, openDeadLetterCount: 5, localOnlyRowCount: 3 },
      ack,
    ),
    false,
  );
  assert.equal(
    shouldPauseSyncEventPullForPendingState(
      { unpushedRowCount: 3, openDeadLetterCount: 1, localOnlyRowCount: 0 },
      ack,
    ),
    true,
  );
});

test("OS-82 summary still reports every category", () => {
  assert.equal(
    formatSyncEventPullPendingSummary({
      unpushedRowCount: 3,
      openDeadLetterCount: 1,
      localOnlyRowCount: 2,
      unpushedTables: ["tasks"],
    }),
    "unpushed=3 deadLetters=1 localOnly=2 tables=tasks",
  );
});
