import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveGoogleAnalyticsOAuthRedirectUri } from "../lib/google-analytics-client.js";

const KEYS = [
  "GOOGLE_ANALYTICS_OAUTH_REDIRECT_URI",
  "GOOGLE_SEARCH_CONSOLE_OAUTH_REDIRECT_URI",
  "GOOGLE_DRIVE_OAUTH_REDIRECT_URI",
  "GOOGLE_CALENDAR_OAUTH_REDIRECT_URI",
  "PUBLIC_API_URL",
  "BACKSTEROS_PUBLIC_API_URL",
] as const;

function withEnv(
  values: Partial<Record<(typeof KEYS)[number], string>>,
  run: () => void,
): void {
  const previous = new Map<string, string | undefined>();
  for (const key of KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const key of KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("resolveGoogleAnalyticsOAuthRedirectUri", () => {
  it("rewrites a Calendar callback base onto the Analytics callback", () => {
    withEnv(
      {
        GOOGLE_CALENDAR_OAUTH_REDIRECT_URI:
          "https://agent.backsteros.com/api/v1/settings/google-calendar/oauth/callback",
      },
      () => {
        assert.equal(
          resolveGoogleAnalyticsOAuthRedirectUri(),
          "https://agent.backsteros.com/api/v1/settings/google-analytics/oauth/callback",
        );
      },
    );
  });

  it("rewrites a Search Console callback base onto the Analytics callback", () => {
    withEnv(
      {
        GOOGLE_SEARCH_CONSOLE_OAUTH_REDIRECT_URI:
          "http://127.0.0.1:8788/api/v1/settings/google-search-console/oauth/callback",
      },
      () => {
        assert.equal(
          resolveGoogleAnalyticsOAuthRedirectUri(),
          "http://127.0.0.1:8788/api/v1/settings/google-analytics/oauth/callback",
        );
      },
    );
  });

  it("keeps an explicit Analytics callback", () => {
    withEnv(
      {
        GOOGLE_ANALYTICS_OAUTH_REDIRECT_URI:
          "https://agent.backsteros.com/api/v1/settings/google-analytics/oauth/callback",
      },
      () => {
        assert.equal(
          resolveGoogleAnalyticsOAuthRedirectUri("http://127.0.0.1:8788"),
          "https://agent.backsteros.com/api/v1/settings/google-analytics/oauth/callback",
        );
      },
    );
  });
});
