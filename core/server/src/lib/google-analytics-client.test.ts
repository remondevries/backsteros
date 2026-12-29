import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildGoogleAnalyticsAuthorizeUrl,
  GOOGLE_ANALYTICS_OAUTH_SCOPES,
  googleAnalyticsReportPropertyPath,
  parseGoogleAnalyticsAccountSummaries,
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

  it("keeps a Data API property path", () => {
    assert.equal(
      googleAnalyticsReportPropertyPath("properties/123"),
      "properties/123",
    );
    assert.equal(googleAnalyticsReportPropertyPath("123"), "properties/123");
  });
});
