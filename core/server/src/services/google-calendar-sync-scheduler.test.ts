import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { GoogleCalendarApiError } from "../lib/google-calendar-client.js";
import {
  GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES,
  googleCalendarPeriodicSync,
  isGoogleCalendarSyncBackoffError,
} from "./google-calendar-sync-scheduler.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(join(HERE, path), "utf8");

describe("google calendar safety-net sync", () => {
  it("is an hourly safety net on cloud only (webhooks are the primary trigger)", () => {
    assert.equal(GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES, 60);
    assert.equal(
      googleCalendarPeriodicSync.resolveIntervalMinutes({ CORE_REPLICATION_ROLE: "cloud" }),
      60,
    );
    assert.equal(
      googleCalendarPeriodicSync.resolveIntervalMinutes({ CORE_REPLICATION_ROLE: "local" }),
      0,
    );
  });

  it("backs off on Google 429 / 5xx only", () => {
    const err = (status: number) => new GoogleCalendarApiError("x", status, "");
    assert.equal(isGoogleCalendarSyncBackoffError(err(429)), true);
    assert.equal(isGoogleCalendarSyncBackoffError(err(503)), true);
    assert.equal(isGoogleCalendarSyncBackoffError(err(400)), false);
    assert.equal(isGoogleCalendarSyncBackoffError(new Error("x")), false);
  });
});

describe("google calendar sync wiring", () => {
  it("settings route and webhook still call syncGoogleCalendar", () => {
    const routeSrc = read("../app/settings-routes.ts");
    assert.match(
      routeSrc,
      /googleCalendarSettingsService\.syncGoogleCalendar\(\s*auth\.workspaceId\s*\)/,
    );
    assert.match(routeSrc, /\/api\/v1\/webhooks\/google-calendar/);
    assert.match(routeSrc, /handleGoogleCalendarWebhook/);
  });

  it("every sync entry point goes through the shared gate", () => {
    const src = read("google-calendar-settings.ts");
    assert.match(src, /googleCalendarSyncGate\.run\(workspaceId/);
    assert.doesNotMatch(src, /tryAcquire/);
  });

  it("skips unchanged events by etag and wakes the peer once per changed run", () => {
    const src = read("google-calendar-settings.ts");
    assert.match(src, /knownEtags\.get\(id\) === etag\) continue/);
    // Entity id is required for the peer to publish SSE after its pull.
    assert.match(
      src,
      /async function announceCalendarChange[\s\S]*?publishWorkspaceUpdatedFromSyncEvent\([\s\S]*?notifyPeerOfEntityWrite\(\{[\s\S]*?entityId,/,
    );
    assert.match(
      src,
      /if \(lastChangedId\) await announceCalendarChange\(workspaceId, lastChangedId\)/,
    );
  });

  it("scheduler reuses syncGoogleCalendarOrThrow (no duplicated Google client logic)", () => {
    const src = read("google-calendar-sync-scheduler.ts");
    assert.match(src, /syncGoogleCalendarOrThrow/);
    assert.doesNotMatch(src, /new GoogleCalendarClient/);
    assert.doesNotMatch(src, /listEvents/);
  });

  it("index boots the google calendar scheduler", () => {
    assert.match(read("../index.ts"), /startGoogleCalendarSyncScheduler/);
  });

  it("local role never registers watches inside sync", () => {
    const settingsSrc = read("google-calendar-settings.ts");
    assert.match(
      settingsSrc,
      /if \(shouldManageGoogleCalendarWatches\(\)\) \{\s*void ensureGoogleCalendarWatches/s,
    );
    assert.match(
      settingsSrc,
      /if \(!shouldManageGoogleCalendarWatches\(\)\) \{\s*return \{\s*ok: true,/s,
    );
  });
});
