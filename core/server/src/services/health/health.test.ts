import assert from "node:assert/strict";
import test from "node:test";

import { computeRecovery, mapZToScore, type RecoveryInput } from "./recovery.js";
import { addDays, amsterdamOffsetMinutes, dayStart, localDate } from "./time.js";
import { toMeters, toMinutes } from "./types.js";

test("Amsterdam days follow DST", () => {
  assert.equal(amsterdamOffsetMinutes(new Date("2026-01-15T12:00:00Z")), 60);
  assert.equal(amsterdamOffsetMinutes(new Date("2026-07-15T12:00:00Z")), 120);
  assert.equal(localDate(new Date("2026-07-15T22:30:00Z")), "2026-07-16");
  assert.equal(localDate(new Date("2026-01-15T22:30:00Z")), "2026-01-15");
  assert.equal(dayStart("2026-03-29").toISOString(), "2026-03-28T23:00:00.000Z");
  assert.equal(dayStart("2026-03-30").toISOString(), "2026-03-29T22:00:00.000Z");
  assert.equal(dayStart("2026-10-26").toISOString(), "2026-10-25T23:00:00.000Z");
});

test("distance and duration units", () => {
  assert.equal(toMeters(2, "km"), 2000);
  assert.equal(toMeters(500, "m"), 500);
  assert.equal(toMinutes(120, "s"), 2);
  assert.equal(toMinutes(1, "hr"), 60);
  assert.equal(toMinutes(30, "min"), 30);
});

test("recovery mapping", () => {
  assert.equal(mapZToScore(0), 50);
  assert.equal(mapZToScore(10), 100);
  assert.equal(mapZToScore(-10), 0);
  const m = new Map<string, RecoveryInput>();
  for (let i = 0; i < 10; i++) {
    const day = addDays("2026-01-01", i);
    m.set(day, { day, hrv: 50, rhr: 55, source: "a" });
  }
  assert.equal(computeRecovery("2026-01-10", m).score, 50);
  m.set("2026-01-10", { day: "2026-01-10", hrv: 60, rhr: 53, source: "a" });
  assert.ok(computeRecovery("2026-01-10", m).score! > 50);
  m.set("2026-01-10", { day: "2026-01-10", hrv: 40, rhr: 60, source: "a" });
  assert.ok(computeRecovery("2026-01-10", m).score! < 50);
});
