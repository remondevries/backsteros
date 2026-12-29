import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildGoogleSearchConsoleAuthorizeUrl,
  GOOGLE_SEARCH_CONSOLE_OAUTH_SCOPES,
  parseGoogleSearchAnalytics,
  parseGoogleSearchConsoleSites,
} from "./google-search-console-client.js";

describe("Google Search Console client", () => {
  it("requests read-only Search Console access", () => {
    const url = new URL(
      buildGoogleSearchConsoleAuthorizeUrl({
        clientId: "client.apps.googleusercontent.com",
        redirectUri:
          "http://127.0.0.1:8788/api/v1/settings/google-search-console/oauth/callback",
        state: "state-1",
      }),
    );
    assert.equal(
      url.searchParams.get("scope"),
      GOOGLE_SEARCH_CONSOLE_OAUTH_SCOPES,
    );
    assert.match(
      url.searchParams.get("scope") ?? "",
      /webmasters\.readonly/,
    );
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("prompt"), "consent");
  });

  it("reads site URLs and ignores incomplete rows", () => {
    assert.deepEqual(
      parseGoogleSearchConsoleSites({
        siteEntry: [
          {
            siteUrl: "sc-domain:no-besitas.com",
            permissionLevel: "siteOwner",
          },
          { permissionLevel: "siteFullUser" },
          { siteUrl: "  https://no-besitas.com/  " },
        ],
      }),
      [
        {
          siteUrl: "sc-domain:no-besitas.com",
          permissionLevel: "siteOwner",
        },
        {
          siteUrl: "https://no-besitas.com/",
          permissionLevel: null,
        },
      ],
    );
    assert.deepEqual(parseGoogleSearchConsoleSites({}), []);
  });

  it("reads search analytics rows and treats missing metrics as zero", () => {
    assert.deepEqual(
      parseGoogleSearchAnalytics({
        rows: [
          {
            keys: ["2026-12-01"],
            clicks: 12,
            impressions: 80,
            ctr: 0.15,
            position: 8.4,
          },
          { clicks: 3 },
        ],
      }),
      [
        {
          keys: ["2026-12-01"],
          clicks: 12,
          impressions: 80,
          ctr: 0.15,
          position: 8.4,
        },
        { keys: [], clicks: 3, impressions: 0, ctr: 0, position: 0 },
      ],
    );
    assert.deepEqual(parseGoogleSearchAnalytics({}), []);
  });
});
