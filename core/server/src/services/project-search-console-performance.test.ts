import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  fillSearchConsoleDays,
  searchConsoleRange,
} from "./project-search-console-performance.js";

describe("Search Console performance range", () => {
  it("ends yesterday and places the previous period immediately before", () => {
    const range = searchConsoleRange(7, new Date("2026-12-29T15:00:00Z"));
    assert.deepEqual(range.current, ["2026-12-22", "2026-12-28"]);
    assert.deepEqual(range.previous, ["2026-12-15", "2026-12-21"]);
  });

  it("fills missing days with zeros", () => {
    const days = fillSearchConsoleDays("2026-12-01", "2026-12-03", [
      {
        keys: ["2026-12-02"],
        clicks: 4,
        impressions: 20,
        ctr: 0.2,
        position: 7.5,
      },
    ]);
    assert.deepEqual(
      days.map((day) => [day.date, day.clicks]),
      [
        ["2026-12-01", 0],
        ["2026-12-02", 4],
        ["2026-12-03", 0],
      ],
    );
  });
});
