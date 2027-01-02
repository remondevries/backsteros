import assert from "node:assert/strict";
import { test } from "node:test";

import { recordHabitDaySchema } from "@backsteros/contracts";

import {
  HabitTimeError,
  habitEntryTimeFromPayload,
  habitEntryTimeToPayload,
  resolveHabitEntryTime,
} from "./habit-time-entry.js";

const now = new Date("2027-01-02T12:00:00.000Z");
const entry = { endedAt: new Date("2027-01-02T09:30:00.000Z"), durationSeconds: 1800 };

type Given = Parameters<typeof resolveHabitEntryTime>[0]["given"];

function times(
  given: Given,
  more: Partial<Parameters<typeof resolveHabitEntryTime>[0]> = {},
) {
  const time = resolveHabitEntryTime({ given, entry: null, checkedOffAt: null, now, ...more });
  return time && [time.startedAt.toISOString().slice(11, 19), time.endedAt.toISOString().slice(11, 19)];
}

test("a check-off takes 15 minutes and ends when it was checked off", () => {
  assert.deepEqual(times({}), ["11:45:00", "12:00:00"]);
  assert.deepEqual(times({}, { checkedOffAt: new Date("2027-01-02T10:15:00Z") }), [
    "10:00:00",
    "10:15:00",
  ]);
});

test("given times win and the rest is filled in", () => {
  assert.deepEqual(times({ startedAt: "2027-01-02T10:00:00+01:00", durationSeconds: 1620 }), [
    "09:00:00",
    "09:27:00",
  ]);
  assert.deepEqual(times({ completedAt: "2027-01-02T10:00:00Z" }), ["09:45:00", "10:00:00"]);
  assert.deepEqual(times({ durationSeconds: 3600 }), ["11:00:00", "12:00:00"]);
  assert.deepEqual(
    times({ startedAt: "2027-01-02T09:00:00Z", completedAt: "2027-01-02T10:00:00Z" }),
    ["09:00:00", "10:00:00"],
  );
});

test("an existing entry keeps what is not given", () => {
  assert.equal(times({}, { entry }), null);
  assert.deepEqual(times({ durationSeconds: 600 }, { entry }), ["09:20:00", "09:30:00"]);
  assert.deepEqual(times({ startedAt: "2027-01-02T08:00:00Z" }, { entry }), [
    "08:00:00",
    "08:30:00",
  ]);
});

test("times that cannot be right are refused", () => {
  const refused: Given[] = [
    { completedAt: "2027-01-02T12:03:00Z" },
    { startedAt: "2027-01-02T11:50:00Z", durationSeconds: 1800 },
    { startedAt: "2027-01-02T11:00:00Z", completedAt: "2027-01-02T10:00:00Z" },
    { startedAt: "2027-01-01T10:00:00Z", completedAt: "2027-01-02T11:00:00Z" },
    {
      startedAt: "2027-01-02T09:00:00Z",
      completedAt: "2027-01-02T10:00:00Z",
      durationSeconds: 60,
    },
  ];
  for (const given of refused) {
    assert.throws(() => times(given), HabitTimeError, JSON.stringify(given));
  }
  // A clock that runs slightly ahead is fine.
  assert.ok(times({ completedAt: "2027-01-02T12:01:00Z" }));
});

test("the request schema bounds the duration and refuses times on a skipped day", () => {
  const day = { dueYmd: "2027-01-02", status: "completed" };
  assert.ok(recordHabitDaySchema.safeParse({ ...day, durationSeconds: 86_400 }).success);
  for (const bad of [
    { durationSeconds: 0 },
    { durationSeconds: -60 },
    { durationSeconds: 86_401 },
    { completedAt: "10:00" },
    { status: "canceled", durationSeconds: 60 },
  ]) {
    assert.equal(recordHabitDaySchema.safeParse({ ...day, ...bad }).success, false, JSON.stringify(bad));
  }
});

test("the times survive the trip to the leader", () => {
  const time = { startedAt: new Date("2027-01-02T09:00:00Z"), endedAt: now };
  assert.deepEqual(habitEntryTimeFromPayload(habitEntryTimeToPayload(time)), time);
  assert.equal(habitEntryTimeFromPayload(habitEntryTimeToPayload(undefined)), undefined);
  assert.equal(
    habitEntryTimeFromPayload({ habit_entry_started_at: "x", habit_entry_ended_at: "y" }),
    undefined,
  );
});
