import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveTimerActivityStatus } from "./task-timer-activity-status.js";

describe("resolveTimerActivityStatus", () => {
  it("stamps timer_started with the task status at activation", () => {
    assert.equal(
      resolveTimerActivityStatus({
        type: "timer_started",
        taskStatus: "in_progress",
      }),
      "in_progress",
    );
  });

  it("copies status from the open start onto timer_stopped", () => {
    assert.equal(
      resolveTimerActivityStatus({
        type: "timer_stopped",
        taskStatus: "completed",
        openStartData: { status: "in_progress" },
      }),
      "in_progress",
    );
  });

  it("falls back to current task status when the open start has no status", () => {
    assert.equal(
      resolveTimerActivityStatus({
        type: "timer_stopped",
        taskStatus: "in_review",
        openStartData: { durationSeconds: 12 },
      }),
      "in_review",
    );
  });

  it("returns null when no status can be resolved", () => {
    assert.equal(
      resolveTimerActivityStatus({
        type: "timer_started",
        taskStatus: "   ",
      }),
      null,
    );
  });
});
