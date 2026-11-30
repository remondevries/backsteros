import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  googleCalendarWebhookUrl,
  isCloudCoreForGoogleCalendarWatches,
  resolveGoogleCalendarWebhookBaseUrl,
  shouldManageGoogleCalendarWatches,
} from "./google-calendar-webhook-url.js";

describe("google calendar webhook URL", () => {
  it("rejects http and loopback bases", () => {
    assert.equal(
      resolveGoogleCalendarWebhookBaseUrl({
        PUBLIC_API_URL: "http://127.0.0.1:8788",
      }),
      null,
    );
    assert.equal(
      googleCalendarWebhookUrl({
        PUBLIC_API_URL: "http://127.0.0.1:8788",
      }),
      null,
    );
  });

  it("accepts https public hosts when role is not local", () => {
    assert.equal(
      resolveGoogleCalendarWebhookBaseUrl({
        PUBLIC_API_URL: "https://api.example.com/extra",
      }),
      "https://api.example.com",
    );
    assert.equal(
      googleCalendarWebhookUrl({
        GOOGLE_CALENDAR_WEBHOOK_BASE_URL: "https://agent.backsteros.com",
        CORE_REPLICATION_ROLE: "cloud",
      }),
      "https://agent.backsteros.com/api/v1/webhooks/google-calendar",
    );
  });

  it("prefers GOOGLE_CALENDAR_WEBHOOK_BASE_URL over other public URLs", () => {
    assert.equal(
      googleCalendarWebhookUrl({
        CORE_REPLICATION_ROLE: "cloud",
        GOOGLE_CALENDAR_WEBHOOK_BASE_URL: "https://agent.backsteros.com",
        PUBLIC_API_URL: "https://other.example.com",
      }),
      "https://agent.backsteros.com/api/v1/webhooks/google-calendar",
    );
  });

  it("falls back to agent.backsteros.com on cloud when no base is set", () => {
    assert.equal(
      resolveGoogleCalendarWebhookBaseUrl({
        CORE_REPLICATION_ROLE: "cloud",
      }),
      "https://agent.backsteros.com",
    );
    assert.equal(
      googleCalendarWebhookUrl({ CORE_REPLICATION_ROLE: "cloud" }),
      "https://agent.backsteros.com/api/v1/webhooks/google-calendar",
    );
  });

  it("returns null on local even when GOOGLE_CALENDAR_WEBHOOK_BASE_URL is set", () => {
    assert.equal(
      resolveGoogleCalendarWebhookBaseUrl({
        CORE_REPLICATION_ROLE: "local",
        GOOGLE_CALENDAR_WEBHOOK_BASE_URL: "https://api.local.backsteros.com",
      }),
      null,
    );
    assert.equal(
      googleCalendarWebhookUrl({
        CORE_REPLICATION_ROLE: "local",
        GOOGLE_CALENDAR_WEBHOOK_BASE_URL: "https://api.local.backsteros.com",
      }),
      null,
    );
  });
});

describe("google calendar watch ownership", () => {
  it("only cloud manages watches", () => {
    assert.equal(
      shouldManageGoogleCalendarWatches({ CORE_REPLICATION_ROLE: "cloud" }),
      true,
    );
    assert.equal(
      isCloudCoreForGoogleCalendarWatches({ CORE_REPLICATION_ROLE: "cloud" }),
      true,
    );
    assert.equal(
      shouldManageGoogleCalendarWatches({ CORE_REPLICATION_ROLE: "local" }),
      false,
    );
    assert.equal(shouldManageGoogleCalendarWatches({}), false);
  });
});
