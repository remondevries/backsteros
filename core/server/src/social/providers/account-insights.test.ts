import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { socialAnalyticsSnapshotSchema } from "@backsteros/contracts";

import { dailySeriesFrom, insightWindows, mergeSeries } from "./account-insights.js";
import { buildBasicAnalytics } from "./basic-analytics.js";

const NOW = new Date("2026-12-26T12:00:00Z");

describe("account insights", () => {
  it("reads daily values for the day before end_time", () => {
    const series = dailySeriesFrom(
      {
        data: [
          {
            name: "reach",
            values: [
              { value: 10, end_time: "2026-12-25T08:00:00+0000" },
              { value: 4, end_time: "2026-12-26T08:00:00+0000" },
            ],
          },
        ],
      },
      "reach",
    );
    assert.deepEqual([...(series ?? [])], [
      ["2026-12-24", 10],
      ["2026-12-25", 4],
    ]);
    assert.equal(dailySeriesFrom({ data: [] }, "reach"), null);
  });

  it("splits long ranges into windows of at most 30 days", () => {
    const windows = insightWindows(30, NOW);
    assert.equal(windows.length, 2);
    for (const window of windows) assert.ok(window.until - window.since <= 30 * 86_400);
    assert.equal(insightWindows(7, NOW).length, 1);
    assert.equal(mergeSeries([null, null]), null);
  });

  it("uses account views, reach and follower gains when present", () => {
    const views = new Map([
      ["2026-12-25", 100],
      ["2026-12-15", 50],
    ]);
    const snapshot = buildBasicAnalytics({
      platform: "instagram",
      platformLabel: "Instagram",
      accountKind: "personal",
      period: "7d",
      followers: 200,
      now: NOW,
      account: {
        views,
        reach: new Map([["2026-12-25", 30]]),
        reachLabel: "Accounts reached",
        followerGains: new Map([["2026-12-25", 5]]),
      },
      posts: [{ postId: "instagram:1", title: "Hi", createdAt: "2026-12-25T10:00:00Z", interactions: 7, impressions: 80 }],
    });
    socialAnalyticsSnapshotSchema.parse(snapshot);
    const byId = Object.fromEntries(snapshot.metrics.map(metric => [metric.id, metric]));
    assert.equal(byId.impressions?.valueLabel, "100");
    assert.equal(byId.impressions?.deltaLabel, "+100%");
    assert.equal(byId.reach?.label, "Accounts reached");
    assert.equal(byId.followers?.deltaLabel, "+5 new");
    assert.equal(byId.followers?.series.at(-3)?.value, 195);
    assert.equal(snapshot.topPosts[0]?.impressionsLabel, "80");
  });
});
