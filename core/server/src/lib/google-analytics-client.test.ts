import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildGoogleAnalyticsAuthorizeUrl,
  GOOGLE_ANALYTICS_OAUTH_SCOPES,
  googleAnalyticsReportPropertyPath,
  parseGoogleAnalyticsAccountSummaries,
  bucketGoogleAnalyticsDevices,
  buildGoogleAnalyticsBreakdownDays,
  isDirectAnalyticsSource,
  isGoogleAnalyticsSource,
  parseGoogleAnalyticsDatedDimensionVisitors,
  parseGoogleAnalyticsDimensionVisitors,
  parseGoogleAnalyticsVisitorDays,
  parseGoogleAnalyticsVisitorTotal,
} from "./google-analytics-client.js";

describe("Google Analytics client", () => {
  it("requests read-only Analytics access", () => {
    const url = new URL(
      buildGoogleAnalyticsAuthorizeUrl({
        clientId: "client.apps.googleusercontent.com",
        redirectUri:
          "http://127.0.0.1:8788/api/v1/settings/google-analytics/oauth/callback",
        state: "state-1",
      }),
    );
    assert.equal(url.searchParams.get("scope"), GOOGLE_ANALYTICS_OAUTH_SCOPES);
    assert.match(url.searchParams.get("scope") ?? "", /analytics\.readonly/);
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("prompt"), "consent");
  });

  it("reads property summaries and ignores incomplete rows", () => {
    assert.deepEqual(
      parseGoogleAnalyticsAccountSummaries({
        accountSummaries: [
          {
            displayName: "Lemo",
            propertySummaries: [
              {
                property: "properties/123",
                displayName: "no-besitas.com",
              },
              { displayName: "Missing id" },
            ],
          },
          {
            propertySummaries: [{ property: "  properties/456  " }],
          },
        ],
      }),
      [
        {
          property: "properties/123",
          displayName: "no-besitas.com",
          accountDisplayName: "Lemo",
        },
        {
          property: "properties/456",
          displayName: null,
          accountDisplayName: null,
        },
      ],
    );
    assert.deepEqual(parseGoogleAnalyticsAccountSummaries({}), []);
  });

  it("reads a visitor total and daily users from a Data API report", () => {
    assert.equal(
      parseGoogleAnalyticsVisitorTotal({
        rows: [{ metricValues: [{ value: "366" }] }],
      }),
      366,
    );
    assert.equal(parseGoogleAnalyticsVisitorTotal({}), 0);
    assert.deepEqual(
      parseGoogleAnalyticsVisitorDays({
        rows: [
          {
            dimensionValues: [{ value: "20261228" }],
            metricValues: [{ value: "71" }],
          },
          { dimensionValues: [{ value: "bad" }], metricValues: [{ value: "1" }] },
        ],
      }),
      [{ date: "2026-12-28", visitors: 71 }],
    );
  });

  it("reads source and device rows and recognizes Direct and Google", () => {
    assert.deepEqual(
      parseGoogleAnalyticsDimensionVisitors({
        rows: [
          {
            dimensionValues: [{ value: "(direct)" }],
            metricValues: [{ value: "93" }],
          },
          { dimensionValues: [{ value: "" }], metricValues: [{ value: "1" }] },
        ],
      }),
      [{ name: "(direct)", visitors: 93 }],
    );
    assert.equal(isDirectAnalyticsSource("(direct)"), true);
    assert.equal(isGoogleAnalyticsSource("google"), true);
    assert.equal(isGoogleAnalyticsSource("www.google.com"), true);
    assert.equal(isGoogleAnalyticsSource("google.nl"), true);
    assert.equal(isGoogleAnalyticsSource("notgoogle.com"), false);
    assert.deepEqual(
      parseGoogleAnalyticsDatedDimensionVisitors({
        rows: [
          {
            dimensionValues: [{ value: "20261228" }, { value: "google.com" }],
            metricValues: [{ value: "4" }],
          },
        ],
      }),
      [{ date: "2026-12-28", name: "google.com", visitors: 4 }],
    );
    assert.deepEqual(
      buildGoogleAnalyticsBreakdownDays(
        [{ date: "2026-12-28", visitors: 10 }],
        [
          { date: "2026-12-28", name: "(direct)", visitors: 6 },
          { date: "2026-12-28", name: "google", visitors: 3 },
        ],
        [
          { date: "2026-12-28", name: "desktop", visitors: 7 },
          { date: "2026-12-28", name: "mobile", visitors: 3 },
        ],
      ),
      [
        {
          date: "2026-12-28",
          visitors: 10,
          direct: 6,
          google: 3,
          desktop: 7,
          mobile: 3,
          tablet: 0,
          otherDevice: 0,
        },
      ],
    );
    assert.deepEqual(
      bucketGoogleAnalyticsDevices([
        { name: "mobile", visitors: 10 },
        { name: "desktop", visitors: 93 },
        { name: "smart tv", visitors: 2 },
      ]),
      [
        { device: "desktop", visitors: 93 },
        { device: "mobile", visitors: 10 },
        { device: "tablet", visitors: 0 },
        { device: "other", visitors: 2 },
      ],
    );
  });

  it("keeps a Data API property path", () => {
    assert.equal(
      googleAnalyticsReportPropertyPath("properties/123"),
      "properties/123",
    );
    assert.equal(googleAnalyticsReportPropertyPath("123"), "properties/123");
  });
});
