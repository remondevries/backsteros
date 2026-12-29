import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  fillSearchConsoleDays,
  rankSearchConsolePages,
  rankSearchConsoleQueries,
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

  it("ranks queries by clicks and reports places gained", () => {
    const rows = rankSearchConsoleQueries(
      [
        { keys: ["quiet query"], clicks: 2, impressions: 40, ctr: 0.05, position: 8 },
        { keys: ["busy query"], clicks: 9, impressions: 30, ctr: 0.3, position: 3.24 },
      ],
      [{ keys: ["busy query"], clicks: 4, impressions: 20, ctr: 0.2, position: 5.1 }],
    );
    assert.deepEqual(rows, [
      {
        query: "busy query",
        clicks: 9,
        impressions: 30,
        position: 3.2,
        positionChange: 1.9,
      },
      {
        query: "quiet query",
        clicks: 2,
        impressions: 40,
        position: 8,
        positionChange: 0,
      },
    ]);
  });

  it("splits pages into gaining and losing click changes", () => {
    const pages = rankSearchConsolePages(
      [
        { keys: ["https://no-besitas.com/up"], clicks: 12, impressions: 20, ctr: 0.6, position: 2 },
        { keys: ["https://no-besitas.com/down"], clicks: 4, impressions: 10, ctr: 0.4, position: 4 },
      ],
      [
        { keys: ["https://no-besitas.com/up"], clicks: 6, impressions: 12, ctr: 0.5, position: 3 },
        { keys: ["https://no-besitas.com/down"], clicks: 8, impressions: 16, ctr: 0.5, position: 3 },
      ],
    );
    assert.deepEqual(pages.gainingPages, [{ path: "/up", clicks: 12, change: 100 }]);
    assert.deepEqual(pages.losingPages, [{ path: "/down", clicks: 4, change: -50 }]);
  });

  it("lists pages that dropped out of Google first when they lost the most clicks", () => {
    const row = (path: string, clicks: number) => ({
      keys: [`https://no-besitas.com${path}`], clicks, impressions: 50, ctr: 0.1, position: 3,
    });
    const pages = rankSearchConsolePages(
      [row("/down", 60)],
      [row("/down", 100), row("/gone", 45), row("/tiny", 1), row("/never", 0)],
    );
    assert.deepEqual(pages.gainingPages, []);
    assert.deepEqual(pages.losingPages, [
      { path: "/gone", clicks: 0, change: -100 },
      { path: "/down", clicks: 60, change: -40 },
      { path: "/tiny", clicks: 0, change: -100 },
    ]);
  });
});
