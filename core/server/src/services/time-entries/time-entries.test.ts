import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OPEN_RUNNING_TIMER_WITHOUT_ENTRY_GRACE_MS } from "@backsteros/contracts";

import {
  resolveOpenEntrySessionSeconds,
  sessionShareFromEntityTotal,
} from "./time-entries.js";

describe("sessionShareFromEntityTotal", () => {
  it("isolates open-session seconds from closed sum", () => {
    assert.equal(sessionShareFromEntityTotal(100, 150), 50);
  });

  it("clamps when entity total is below closed sum", () => {
    assert.equal(sessionShareFromEntityTotal(100, 80), 0);
  });

  it("matches PF-52-style cache = closed + open session", () => {
    assert.equal(sessionShareFromEntityTotal(3165, 8199), 5034);
  });
});

describe("resolveOpenEntrySessionSeconds", () => {
  const startedAt = new Date("2026-11-24T10:41:54.368Z");

  it("freezes at checkpoint for a multi-day stale open entry", () => {
    const updatedAt = new Date("2026-11-24T12:06:14.258Z");
    const now = new Date("2026-11-30T18:00:00.000Z");
    assert.ok(
      now.getTime() - updatedAt.getTime() > OPEN_RUNNING_TIMER_WITHOUT_ENTRY_GRACE_MS,
    );
    assert.equal(
      resolveOpenEntrySessionSeconds({
        startedAt,
        updatedAt,
        durationSeconds: 5034,
        now,
      }),
      5034,
    );
  });

  it("adds elapsed since last checkpoint while actively checkpointed", () => {
    const updatedAt = new Date("2026-11-30T17:59:30.000Z");
    const now = new Date("2026-11-30T18:00:00.000Z");
    assert.equal(
      resolveOpenEntrySessionSeconds({
        startedAt,
        updatedAt,
        durationSeconds: 100,
        now,
      }),
      130,
    );
  });

  it("treats a never-checkpointed fresh start as wall from start", () => {
    const started = new Date("2026-11-30T17:59:00.000Z");
    const now = new Date("2026-11-30T18:00:00.000Z");
    assert.equal(
      resolveOpenEntrySessionSeconds({
        startedAt: started,
        updatedAt: started,
        durationSeconds: 0,
        now,
      }),
      60,
    );
  });
});
