import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  eventWallMs,
  matchOccurrences,
  moveSeries,
  recurrenceAfter,
  shiftRecurrence,
} from "./google-calendar-series.js";

const timeZone = "Europe/Amsterdam";
const at = (dateTime: string) => ({ dateTime });

describe("google-calendar-series", () => {
  it("moves a series by its occurrence, across daylight saving, with the new duration", () => {
    const moved = moveSeries({
      // Winter: 10:00 in Amsterdam.
      series: { start: at("2027-01-04T09:00:00Z") },
      // Summer: 10:00 → 11:30, now 45 minutes long.
      from: at("2027-07-05T08:00:00Z"),
      to: { start: at("2027-07-05T09:30:00Z"), end: at("2027-07-05T10:15:00Z") },
      timeZone,
    });
    assert.deepEqual(moved.start, { dateTime: "2027-01-04T11:30:00", timeZone });
    assert.deepEqual(moved.end, { dateTime: "2027-01-04T12:15:00", timeZone });
    assert.equal(moved.deltaMs, 90 * 60 * 1000);
  });

  it("turns a timed series into an all-day one and back", () => {
    const allDay = moveSeries({
      series: { start: at("2027-01-04T09:00:00Z") },
      from: at("2027-01-11T09:00:00Z"),
      to: { start: { date: "2027-01-12" }, end: { date: "2027-01-13" } },
      timeZone,
    });
    assert.deepEqual(allDay.start, { date: "2027-01-05" });
    assert.deepEqual(allDay.end, { date: "2027-01-06" });
    const timed = moveSeries({
      series: { start: { date: "2027-01-05" } },
      from: { date: "2027-01-12" },
      to: { start: at("2027-01-12T09:00:00Z"), end: at("2027-01-12T10:00:00Z") },
      timeZone,
    });
    assert.deepEqual(timed.start, { dateTime: "2027-01-05T10:00:00", timeZone });
  });

  it("moves the weekday and the end of a weekly rule along", () => {
    const move = {
      from: at("2027-01-04T09:00:00Z"),
      to: at("2027-01-05T10:00:00Z"),
      timeZone,
    };
    assert.deepEqual(
      shiftRecurrence(["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270201T090000Z"], move),
      ["RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270202T100000Z"],
    );
    assert.deepEqual(shiftRecurrence(["RRULE:FREQ=DAILY;COUNT=4"], move), [
      "RRULE:FREQ=DAILY;COUNT=4",
    ]);
  });

  it("refuses a day change it cannot express, but allows an hour change", () => {
    const from = at("2027-01-04T09:00:00Z");
    for (const rule of [
      "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
      "RRULE:FREQ=MONTHLY;BYDAY=1MO",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=4",
    ]) {
      assert.throws(
        () => shiftRecurrence([rule], { from, to: at("2027-01-05T09:00:00Z"), timeZone }),
        /fixed days/,
      );
      assert.deepEqual(
        shiftRecurrence([rule], { from, to: at("2027-01-04T10:00:00Z"), timeZone }),
        [rule],
      );
    }
  });

  it("gives the rest of a counted series to the new half", () => {
    assert.deepEqual(recurrenceAfter(["RRULE:FREQ=DAILY;COUNT=10"], 4), [
      "RRULE:FREQ=DAILY;COUNT=6",
    ]);
    assert.deepEqual(recurrenceAfter(["RRULE:FREQ=DAILY;UNTIL=20270201"], 4), [
      "RRULE:FREQ=DAILY;UNTIL=20270201",
    ]);
  });

  it("pairs old occurrences with new ones, also when a day's shift makes ids overlap", () => {
    const day = (id: string, date: string) => ({ id, event: { start: { date } } });
    const matched = matchOccurrences(
      [day("a", "2027-01-04"), day("b", "2027-01-05"), day("c", "2027-01-06")],
      [day("b", "2027-01-05"), day("c", "2027-01-06")],
      { deltaMs: 24 * 60 * 60 * 1000, timeZone },
    );
    assert.deepEqual([...matched], [["a", "b"], ["b", "c"]]);
  });

  it("pairs on the original time, not on where someone dragged an occurrence", () => {
    const matched = matchOccurrences(
      [
        {
          id: "old",
          event: {
            start: at("2027-01-06T15:00:00Z"),
            originalStartTime: at("2027-01-04T09:00:00Z"),
          },
        },
      ],
      [{ id: "new", event: { start: at("2027-01-04T10:00:00Z") } }],
      { deltaMs: 60 * 60 * 1000, timeZone },
    );
    assert.equal(matched.get("old"), "new");
  });

  it("reads all-day and timed starts on the same clock", () => {
    assert.equal(eventWallMs({ date: "2027-01-04" }, timeZone), Date.UTC(2027, 0, 4));
    assert.equal(
      eventWallMs(at("2027-01-04T09:00:00Z"), timeZone),
      Date.UTC(2027, 0, 4, 10),
    );
    assert.equal(eventWallMs(undefined, timeZone), null);
  });
});
