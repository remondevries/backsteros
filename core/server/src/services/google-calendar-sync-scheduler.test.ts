import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { GoogleCalendarSyncResult } from "@backsteros/contracts";

import { GoogleCalendarApiError } from "../lib/google-calendar-client.js";
import {
  GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES,
  GOOGLE_CALENDAR_SYNC_INTERVAL_ENV,
  computeGoogleCalendarSyncBackoffMs,
  configureGoogleCalendarSyncSchedulerForTests,
  getLastScheduledGoogleCalendarSyncAtForTests,
  googleCalendarSyncIntervalMs,
  isGoogleCalendarSyncBackoffError,
  resetGoogleCalendarSyncSchedulerForTests,
  resolveGoogleCalendarSyncIntervalMinutes,
  runGoogleCalendarSyncTick,
  startGoogleCalendarSyncScheduler,
  stopGoogleCalendarSyncScheduler,
  syncOneGoogleCalendarTarget,
} from "./google-calendar-sync-scheduler.js";
import {
  resetGoogleCalendarSyncLocksForTests,
  tryAcquireGoogleCalendarSyncLock,
  releaseGoogleCalendarSyncLock,
} from "./google-calendar-sync-lock.js";
import { isCloudCoreForGoogleCalendarWatches } from "../lib/google-calendar-webhook-url.js";

const HERE = dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  resetGoogleCalendarSyncSchedulerForTests();
  resetGoogleCalendarSyncLocksForTests();
});

function silentLog() {
  return {
    info() {},
    warn() {},
    error() {},
  };
}

describe("google calendar sync scheduler gating", () => {
  it("never runs when CORE_REPLICATION_ROLE=local", () => {
    assert.equal(
      isCloudCoreForGoogleCalendarWatches({ CORE_REPLICATION_ROLE: "local" }),
      false,
    );
    assert.equal(
      resolveGoogleCalendarSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "local",
        [GOOGLE_CALENDAR_SYNC_INTERVAL_ENV]: "15",
      }),
      0,
    );
    assert.equal(
      googleCalendarSyncIntervalMs({
        CORE_REPLICATION_ROLE: "local",
        [GOOGLE_CALENDAR_SYNC_INTERVAL_ENV]: "15",
      }),
      0,
    );
    const stop = startGoogleCalendarSyncScheduler({
      CORE_REPLICATION_ROLE: "local",
      [GOOGLE_CALENDAR_SYNC_INTERVAL_ENV]: "15",
    });
    stop();
    stopGoogleCalendarSyncScheduler();
  });

  it("never runs when CORE_REPLICATION_ROLE is unset", () => {
    assert.equal(isCloudCoreForGoogleCalendarWatches({}), false);
    assert.equal(resolveGoogleCalendarSyncIntervalMinutes({}), 0);
  });

  it("defaults to 15 minutes on cloud when env unset", () => {
    assert.equal(
      resolveGoogleCalendarSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
      }),
      GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES,
    );
    assert.equal(
      googleCalendarSyncIntervalMs({ CORE_REPLICATION_ROLE: "cloud" }),
      GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES * 60_000,
    );
  });

  it("treats interval 0 as off on cloud", () => {
    assert.equal(
      resolveGoogleCalendarSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
        [GOOGLE_CALENDAR_SYNC_INTERVAL_ENV]: "0",
      }),
      0,
    );
    const stop = startGoogleCalendarSyncScheduler({
      CORE_REPLICATION_ROLE: "cloud",
      [GOOGLE_CALENDAR_SYNC_INTERVAL_ENV]: "0",
    });
    stop();
  });

  it("treats invalid interval as off", () => {
    assert.equal(
      resolveGoogleCalendarSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
        [GOOGLE_CALENDAR_SYNC_INTERVAL_ENV]: "nope",
      }),
      0,
    );
  });
});

describe("google calendar sync overlap + backoff", () => {
  it("skips when a sync lock is already held (manual overlap)", async () => {
    const workspaceId = "ws_locked";
    assert.equal(tryAcquireGoogleCalendarSyncLock(workspaceId), true);
    let syncCalls = 0;
    configureGoogleCalendarSyncSchedulerForTests({
      syncImpl: async () => {
        syncCalls += 1;
        return {
          ok: true,
          error: null,
          upserted: 0,
          removed: 0,
          calendarCount: 0,
          lastSyncedAt: null,
        };
      },
      log: silentLog(),
      random: () => 0,
    });
    const outcome = await syncOneGoogleCalendarTarget({ workspaceId });
    assert.equal(outcome, "skipped_busy");
    assert.equal(syncCalls, 0);
    releaseGoogleCalendarSyncLock(workspaceId);
  });

  it("skips when syncImpl reports already in progress", async () => {
    configureGoogleCalendarSyncSchedulerForTests({
      syncImpl: async () => {
        throw new GoogleCalendarApiError(
          "Google Calendar sync already in progress.",
          409,
          "",
        );
      },
      log: silentLog(),
      random: () => 0,
    });
    const outcome = await syncOneGoogleCalendarTarget({
      workspaceId: "ws_busy",
    });
    assert.equal(outcome, "skipped_busy");
  });

  it("backs off on Google 429 and skips until expiry", async () => {
    let now = 1_000_000;
    let calls = 0;
    configureGoogleCalendarSyncSchedulerForTests({
      now: () => now,
      random: () => 0,
      log: silentLog(),
      syncImpl: async () => {
        calls += 1;
        throw new GoogleCalendarApiError("rate limited", 429, "");
      },
    });
    assert.equal(
      isGoogleCalendarSyncBackoffError(
        new GoogleCalendarApiError("rate limited", 429, ""),
      ),
      true,
    );
    assert.equal(
      await syncOneGoogleCalendarTarget({ workspaceId: "ws_rl" }),
      "failed",
    );
    assert.equal(calls, 1);
    const backoff = computeGoogleCalendarSyncBackoffMs(1);
    now += backoff - 1;
    assert.equal(
      await syncOneGoogleCalendarTarget({ workspaceId: "ws_rl" }),
      "skipped_backoff",
    );
    assert.equal(calls, 1);
  });

  it("backs off on Google 5xx", () => {
    assert.equal(
      isGoogleCalendarSyncBackoffError(
        new GoogleCalendarApiError("unavailable", 503, ""),
      ),
      true,
    );
    assert.equal(
      isGoogleCalendarSyncBackoffError(
        new GoogleCalendarApiError("bad request", 400, ""),
      ),
      false,
    );
  });

  it("records last scheduled sync time in-process after success", async () => {
    const result: GoogleCalendarSyncResult = {
      ok: true,
      error: null,
      upserted: 2,
      removed: 1,
      calendarCount: 1,
      lastSyncedAt: "2026-11-30T12:00:00.000Z",
    };
    configureGoogleCalendarSyncSchedulerForTests({
      random: () => 0,
      log: silentLog(),
      listTargetsImpl: async () => [{ workspaceId: "ws_ok" }],
      syncImpl: async () => result,
    });
    const summary = await runGoogleCalendarSyncTick();
    assert.deepEqual(summary, { synced: 1, skipped: 0, failed: 0 });
    assert.equal(
      getLastScheduledGoogleCalendarSyncAtForTests("ws_ok"),
      "2026-11-30T12:00:00.000Z",
    );
  });

  it("logs failures without throwing from a tick", async () => {
    configureGoogleCalendarSyncSchedulerForTests({
      random: () => 0,
      log: silentLog(),
      listTargetsImpl: async () => [{ workspaceId: "ws_fail" }],
      syncImpl: async () => {
        throw new Error("boom");
      },
    });
    const summary = await runGoogleCalendarSyncTick();
    assert.equal(summary.failed, 1);
    assert.equal(summary.synced, 0);
  });
});

describe("manual google calendar sync path unchanged", () => {
  it("settings route still calls syncGoogleCalendar", () => {
    const routeSrc = readFileSync(
      join(HERE, "../app/settings-routes.ts"),
      "utf8",
    );
    assert.match(
      routeSrc,
      /googleCalendarSettingsService\.syncGoogleCalendar\(\s*auth\.workspaceId\s*\)/,
    );
    assert.match(routeSrc, /\/api\/v1\/webhooks\/google-calendar/);
    assert.match(
      routeSrc,
      /handleGoogleCalendarWebhook/,
    );
  });

  it("scheduler reuses syncGoogleCalendarOrThrow (no duplicated Google client logic)", () => {
    const src = readFileSync(
      join(HERE, "google-calendar-sync-scheduler.ts"),
      "utf8",
    );
    assert.match(src, /from "\.\/google-calendar-settings\.js"/);
    assert.match(src, /syncGoogleCalendarOrThrow/);
    assert.doesNotMatch(src, /new GoogleCalendarClient/);
    assert.doesNotMatch(src, /listEvents/);
    assert.doesNotMatch(src, /watchEvents/);
  });

  it("index boots the google calendar scheduler", () => {
    const indexSrc = readFileSync(join(HERE, "../index.ts"), "utf8");
    assert.match(indexSrc, /startGoogleCalendarSyncScheduler/);
  });

  it("local role never registers watches inside sync", () => {
    const settingsSrc = readFileSync(
      join(HERE, "google-calendar-settings.ts"),
      "utf8",
    );
    assert.match(settingsSrc, /shouldManageGoogleCalendarWatches\(\)/);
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
