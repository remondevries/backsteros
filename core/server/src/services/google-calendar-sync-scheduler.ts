/**
 * Google Calendar safety-net sync (cloud only).
 *
 * Primary trigger is the Google push webhook (instant). This hourly tick only
 * catches missed notifications and renews watch channels inside the sync, so
 * channels never depend on someone opening the desktop calendar.
 *
 * GOOGLE_CALENDAR_SYNC_INTERVAL_MINUTES: default 60 on cloud; 0 = off.
 */

import { and, isNotNull, sql } from "drizzle-orm";

import { db } from "../db/index.js";
import { workspaceIntegrationSecrets } from "../db/schema.js";
import { GoogleCalendarApiError } from "../lib/google-calendar-client.js";
import { createPeriodicSync } from "./integration-sync/periodic-sync.js";
import {
  googleCalendarSyncGate,
  syncGoogleCalendarOrThrow,
} from "./google-calendar-settings.js";

export const GOOGLE_CALENDAR_SYNC_INTERVAL_ENV =
  "GOOGLE_CALENDAR_SYNC_INTERVAL_MINUTES" as const;
export const GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES = 60;

export type GoogleCalendarSyncTarget = { workspaceId: string };

export async function listGoogleCalendarSyncTargets(): Promise<
  GoogleCalendarSyncTarget[]
> {
  const rows = await db
    .select({ workspaceId: workspaceIntegrationSecrets.workspaceId })
    .from(workspaceIntegrationSecrets)
    .where(
      and(
        isNotNull(workspaceIntegrationSecrets.googleCalendarRefreshToken),
        sql`length(trim(${workspaceIntegrationSecrets.googleCalendarRefreshToken})) > 0`,
      ),
    );
  return rows.map((row) => ({ workspaceId: row.workspaceId }));
}

/** Rate-limit / server errors → back off the next scheduled attempt. */
export function isGoogleCalendarSyncBackoffError(error: unknown): boolean {
  if (!(error instanceof GoogleCalendarApiError)) return false;
  return error.status === 429 || (error.status >= 500 && error.status <= 599);
}

export const googleCalendarPeriodicSync =
  createPeriodicSync<GoogleCalendarSyncTarget>({
    name: "google-calendar-sync",
    intervalEnv: GOOGLE_CALENDAR_SYNC_INTERVAL_ENV,
    defaultMinutes: GOOGLE_CALENDAR_SYNC_DEFAULT_MINUTES,
    keyOf: (target) => target.workspaceId,
    listTargets: listGoogleCalendarSyncTargets,
    sync: async (target) => {
      const result = await syncGoogleCalendarOrThrow(target.workspaceId);
      if (!result.ok) {
        throw new Error(result.error ?? "Google Calendar sync failed");
      }
      return {
        summary: `upserted=${result.upserted} removed=${result.removed}`,
        lastSyncedAt: result.lastSyncedAt,
      };
    },
    isInFlight: (target) => googleCalendarSyncGate.isInFlight(target.workspaceId),
    isBackoffError: isGoogleCalendarSyncBackoffError,
  });

export function startGoogleCalendarSyncScheduler(
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  return googleCalendarPeriodicSync.start(env);
}
