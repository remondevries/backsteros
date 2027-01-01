import { randomBytes } from "node:crypto";

import { and, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";

import type {
  ExternalCalendarEvent,
  GoogleCalendarCalendarSummary,
  GoogleCalendarOAuthStartResult,
  GoogleCalendarSettings,
  GoogleCalendarSyncResult,
  GoogleCalendarTestConnectionResult,
  ListExternalCalendarEventsQuery,
  UpdateGoogleCalendarSettingsInput,
} from "@backsteros/contracts";
import { parseBareEmailAddress } from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  contacts,
  externalCalendarEvents,
  meetings,
  workspaceIntegrationSecrets,
} from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import {
  attendeesFromRaw,
  mergeGoogleAttendees,
  primaryEmailForContact,
} from "../lib/google-calendar-attendees.js";
import {
  buildGoogleAuthorizeUrl,
  exchangeGoogleAuthorizationCode,
  externalCalendarEventId,
  GoogleCalendarApiError,
  GoogleCalendarClient,
  refreshGoogleAccessToken,
  resolveGoogleCalendarEventLocation,
  type GoogleCalendarEvent,
} from "../lib/google-calendar-client.js";

export { mergeGoogleAttendees } from "../lib/google-calendar-attendees.js";
import {
  googleCalendarWebhookUrl,
  resolveGoogleCalendarWebhookBaseUrl,
  shouldManageGoogleCalendarWatches,
} from "../lib/google-calendar-webhook-url.js";
import { softDeleteMeetingCrmActivities } from "./crm-activities.js";
import type { DbExecutor } from "./crm-domain/shared.js";
import { previewCursorApiKey } from "./cursor-settings.js";
import { createSyncGate } from "./integration-sync/sync-gate.js";
import { assertTaskLabelIds } from "./task-labels.js";

export {
  googleCalendarWebhookUrl,
  isCloudCoreForGoogleCalendarWatches,
  resolveGoogleCalendarWebhookBaseUrl,
  shouldManageGoogleCalendarWatches,
} from "../lib/google-calendar-webhook-url.js";

export const GOOGLE_CALENDAR_PROVIDER = "google_calendar";

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const ACCESS_TOKEN_SKEW_MS = 60_000;
const DEFAULT_SYNC_PAST_DAYS = 30;
const DEFAULT_SYNC_FUTURE_DAYS = 90;
/** Renew watch channels when fewer than this many ms remain. */
const WATCH_RENEW_WITHIN_MS = 24 * 60 * 60 * 1000;
/** Ask Google for ~6.5 days (under Calendar’s typical channel max). */
const WATCH_TTL_MS = 6 * 24 * 60 * 60 * 1000 + 12 * 60 * 60 * 1000;

export type GoogleCalendarWatchChannel = {
  calendarId: string;
  channelId: string;
  resourceId: string;
  expiration: string;
  token: string;
  /** Webhook address used when the channel was created (for cloud takeover). */
  address?: string;
};

type OAuthPending = {
  workspaceId: string;
  redirectUri: string;
  expiresAt: number;
};

const oauthPendingByState = new Map<string, OAuthPending>();

type AgendaPrefs = {
  dockOrder: string[];
  dockHidden: string[];
  dockColors?: Record<string, string>;
  dockNames?: Record<string, string>;
  dockLabels?: Record<string, string>;
};

type SecretRow = {
  googleCalendarClientId: string | null;
  googleCalendarClientSecret: string | null;
  googleCalendarRefreshToken: string | null;
  googleCalendarAccessToken: string | null;
  googleCalendarAccessTokenExpiresAt: Date | null;
  googleCalendarAccountEmail: string | null;
  googleCalendarSelectedCalendarIds: string[] | null;
  googleCalendarAgendaPrefs: AgendaPrefs | Record<string, unknown> | null;
  googleCalendarEventLabelId: string | null;
  googleCalendarLastSyncedAt: Date | null;
  googleCalendarWatchChannels: GoogleCalendarWatchChannel[] | null;
};

function pruneOAuthPending(): void {
  const now = Date.now();
  for (const [state, entry] of oauthPendingByState) {
    if (entry.expiresAt <= now) oauthPendingByState.delete(state);
  }
}

export function resolveGoogleCalendarOAuthRedirectUri(
  requestOrigin?: string | null,
): string {
  const fromEnv =
    process.env.GOOGLE_CALENDAR_OAUTH_REDIRECT_URI?.trim() ||
    process.env.PUBLIC_API_URL?.trim() ||
    process.env.BACKSTEROS_PUBLIC_API_URL?.trim() ||
    "";
  const base = (fromEnv || requestOrigin?.trim() || "http://127.0.0.1:8788").replace(
    /\/$/,
    "",
  );
  if (base.includes("/api/v1/settings/google-calendar/oauth/callback")) {
    return base;
  }
  return `${base}/api/v1/settings/google-calendar/oauth/callback`;
}

function envClientId(): string | null {
  return process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() || null;
}

function envClientSecret(): string | null {
  return process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() || null;
}

async function getSecretRow(workspaceId: string): Promise<SecretRow | null> {
  const [row] = await db
    .select({
      googleCalendarClientId: workspaceIntegrationSecrets.googleCalendarClientId,
      googleCalendarClientSecret:
        workspaceIntegrationSecrets.googleCalendarClientSecret,
      googleCalendarRefreshToken:
        workspaceIntegrationSecrets.googleCalendarRefreshToken,
      googleCalendarAccessToken:
        workspaceIntegrationSecrets.googleCalendarAccessToken,
      googleCalendarAccessTokenExpiresAt:
        workspaceIntegrationSecrets.googleCalendarAccessTokenExpiresAt,
      googleCalendarAccountEmail:
        workspaceIntegrationSecrets.googleCalendarAccountEmail,
      googleCalendarSelectedCalendarIds:
        workspaceIntegrationSecrets.googleCalendarSelectedCalendarIds,
      googleCalendarAgendaPrefs:
        workspaceIntegrationSecrets.googleCalendarAgendaPrefs,
      googleCalendarEventLabelId:
        workspaceIntegrationSecrets.googleCalendarEventLabelId,
      googleCalendarLastSyncedAt:
        workspaceIntegrationSecrets.googleCalendarLastSyncedAt,
      googleCalendarWatchChannels:
        workspaceIntegrationSecrets.googleCalendarWatchChannels,
    })
    .from(workspaceIntegrationSecrets)
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId))
    .limit(1);
  return row ?? null;
}

function parseWatchChannels(raw: unknown): GoogleCalendarWatchChannel[] {
  if (!Array.isArray(raw)) return [];
  const out: GoogleCalendarWatchChannel[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const calendarId =
      typeof record.calendarId === "string" ? record.calendarId.trim() : "";
    const channelId =
      typeof record.channelId === "string" ? record.channelId.trim() : "";
    const resourceId =
      typeof record.resourceId === "string" ? record.resourceId.trim() : "";
    const expiration =
      typeof record.expiration === "string" ? record.expiration.trim() : "";
    const token = typeof record.token === "string" ? record.token.trim() : "";
    const address =
      typeof record.address === "string" ? record.address.trim() : "";
    if (!calendarId || !channelId || !resourceId || !token) continue;
    out.push({
      calendarId,
      channelId,
      resourceId,
      expiration,
      token,
      ...(address ? { address } : {}),
    });
  }
  return out;
}

function resolveClientId(row: SecretRow | null): string | null {
  return row?.googleCalendarClientId?.trim() || envClientId();
}

function resolveClientSecret(row: SecretRow | null): string | null {
  return row?.googleCalendarClientSecret?.trim() || envClientSecret();
}

function selectedCalendarIds(row: SecretRow | null): string[] {
  const raw = row?.googleCalendarSelectedCalendarIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === "string" && Boolean(id.trim()));
}

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

function normalizeByCalendar(
  raw: unknown,
  maxLength: number,
): Record<string, string> {
  const values: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return values;
  for (const [key, entry] of Object.entries(raw)) {
    const id = key.trim();
    const value = typeof entry === "string" ? entry.trim().slice(0, maxLength) : "";
    if (id && id.length <= 200 && value) values[id] = value;
  }
  return values;
}

function normalizeAgendaPrefs(raw: unknown): AgendaPrefs {
  const source =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const dockOrder = Array.isArray(source.dockOrder)
    ? source.dockOrder
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter(Boolean)
        .slice(0, 50)
    : [];
  const dockHidden = Array.isArray(source.dockHidden)
    ? source.dockHidden
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter(Boolean)
        .slice(0, 50)
    : [];
  const colorsRaw =
    source.dockColors &&
    typeof source.dockColors === "object" &&
    !Array.isArray(source.dockColors)
      ? (source.dockColors as Record<string, unknown>)
      : {};
  const dockColors: Record<string, string> = {};
  for (const [key, value] of Object.entries(colorsRaw)) {
    const id = key.trim();
    if (!id || id.length > 200) continue;
    if (typeof value !== "string" || !HEX_COLOR_RE.test(value)) continue;
    dockColors[id] = value;
  }
  const dockNames = normalizeByCalendar(source.dockNames, 100);
  const dockLabels = normalizeByCalendar(source.dockLabels, 200);
  return {
    dockOrder,
    dockHidden,
    ...(Object.keys(dockColors).length > 0 ? { dockColors } : {}),
    ...(Object.keys(dockNames).length > 0 ? { dockNames } : {}),
    ...(Object.keys(dockLabels).length > 0 ? { dockLabels } : {}),
  };
}

export async function getGoogleCalendarSettings(
  workspaceId: string,
  requestOrigin?: string | null,
): Promise<GoogleCalendarSettings> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  const refreshToken = row?.googleCalendarRefreshToken?.trim() || null;
  const channels = parseWatchChannels(row?.googleCalendarWatchChannels);
  const webhookUrl = googleCalendarWebhookUrl();
  const now = Date.now();
  const activeChannels = channels.filter((channel) => {
    const exp = Date.parse(channel.expiration);
    return Number.isFinite(exp) ? exp > now : true;
  });
  return {
    clientIdConfigured: Boolean(clientId),
    clientSecretConfigured: Boolean(clientSecret),
    refreshTokenConfigured: Boolean(refreshToken),
    connected: Boolean(clientId && clientSecret && refreshToken),
    accountEmail: row?.googleCalendarAccountEmail?.trim() || null,
    selectedCalendarIds: selectedCalendarIds(row),
    agendaPrefs: normalizeAgendaPrefs(row?.googleCalendarAgendaPrefs),
    eventLabelId: row?.googleCalendarEventLabelId ?? null,
    lastSyncedAt: row?.googleCalendarLastSyncedAt?.toISOString() ?? null,
    oauthRedirectUri: resolveGoogleCalendarOAuthRedirectUri(requestOrigin),
    pushEnabled: Boolean(webhookUrl && activeChannels.length > 0),
    pushWebhookUrl: webhookUrl,
    pushChannelCount: activeChannels.length,
    pushError: webhookUrl
      ? null
      : shouldManageGoogleCalendarWatches()
        ? "Push needs a public HTTPS API URL (set GOOGLE_CALENDAR_WEBHOOK_BASE_URL, e.g. https://agent.backsteros.com)."
        : "Google Calendar push watches are owned by cloud-core (set CORE_REPLICATION_ROLE=cloud + GOOGLE_CALENDAR_WEBHOOK_BASE_URL there).",
  };
}

export async function updateGoogleCalendarSettings(
  workspaceId: string,
  patch: UpdateGoogleCalendarSettingsInput,
  requestOrigin?: string | null,
): Promise<GoogleCalendarSettings> {
  const current = await getSecretRow(workspaceId);
  let nextClientId = current?.googleCalendarClientId ?? null;
  let nextClientSecret = current?.googleCalendarClientSecret ?? null;
  let nextRefresh = current?.googleCalendarRefreshToken ?? null;
  let nextSelected = selectedCalendarIds(current);
  let nextAgendaPrefs = normalizeAgendaPrefs(current?.googleCalendarAgendaPrefs);
  let clearTokens = false;
  const agendaPrefsPatched = patch.agendaPrefs !== undefined;

  if (patch.clientId !== undefined) {
    const trimmed = patch.clientId.trim();
    nextClientId = trimmed.length > 0 ? trimmed : null;
    clearTokens = true;
  }
  if (patch.clientSecret !== undefined) {
    const trimmed = patch.clientSecret.trim();
    nextClientSecret = trimmed.length > 0 ? trimmed : null;
    clearTokens = true;
  }
  if (patch.refreshToken !== undefined) {
    const trimmed = patch.refreshToken.trim();
    nextRefresh = trimmed.length > 0 ? trimmed : null;
    clearTokens = true;
  }
  if (patch.selectedCalendarIds !== undefined) {
    nextSelected = patch.selectedCalendarIds.map((id) => id.trim()).filter(Boolean);
  }
  if (patch.agendaPrefs !== undefined) {
    // The agenda saves without names and labels: keep the ones from settings.
    nextAgendaPrefs = normalizeAgendaPrefs({
      ...patch.agendaPrefs,
      dockNames: patch.agendaPrefs.dockNames ?? nextAgendaPrefs.dockNames,
      dockLabels: patch.agendaPrefs.dockLabels ?? nextAgendaPrefs.dockLabels,
    });
  }
  if (patch.eventLabelId) {
    await assertTaskLabelIds(workspaceId, [patch.eventLabelId]);
  }

  if (clearTokens && !nextRefresh) {
    await stopGoogleCalendarWatches(workspaceId).catch(() => {});
  }

  await db
    .insert(workspaceIntegrationSecrets)
    .values({
      workspaceId,
      googleCalendarClientId: nextClientId,
      googleCalendarClientSecret: nextClientSecret,
      googleCalendarRefreshToken: nextRefresh,
      googleCalendarAccessToken: clearTokens
        ? null
        : (current?.googleCalendarAccessToken ?? null),
      googleCalendarAccessTokenExpiresAt: clearTokens
        ? null
        : (current?.googleCalendarAccessTokenExpiresAt ?? null),
      googleCalendarAccountEmail: clearTokens
        ? null
        : (current?.googleCalendarAccountEmail ?? null),
      googleCalendarSelectedCalendarIds: nextSelected,
      googleCalendarAgendaPrefs: nextAgendaPrefs,
      googleCalendarEventLabelId: patch.eventLabelId ?? null,
      googleCalendarWatchChannels:
        clearTokens && !nextRefresh
          ? []
          : (current?.googleCalendarWatchChannels ?? []),
    })
    .onConflictDoUpdate({
      target: workspaceIntegrationSecrets.workspaceId,
      set: {
        googleCalendarClientId: nextClientId,
        googleCalendarClientSecret: nextClientSecret,
        googleCalendarRefreshToken: nextRefresh,
        ...(clearTokens
          ? {
              googleCalendarAccessToken: null,
              googleCalendarAccessTokenExpiresAt: null,
              googleCalendarAccountEmail:
                patch.refreshToken !== undefined && nextRefresh
                  ? current?.googleCalendarAccountEmail ?? null
                  : null,
              ...(nextRefresh
                ? {}
                : { googleCalendarWatchChannels: [] }),
            }
          : {}),
        googleCalendarSelectedCalendarIds: nextSelected,
        ...(agendaPrefsPatched
          ? { googleCalendarAgendaPrefs: nextAgendaPrefs }
          : {}),
        ...(patch.eventLabelId !== undefined
          ? { googleCalendarEventLabelId: patch.eventLabelId }
          : {}),
        updatedAt: new Date(),
      },
    });

  return getGoogleCalendarSettings(workspaceId, requestOrigin);
}

export async function startGoogleCalendarOAuth(
  workspaceId: string,
  requestOrigin?: string | null,
): Promise<GoogleCalendarOAuthStartResult> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  if (!clientId || !clientSecret) {
    throw new Error(
      "Google Calendar OAuth client id and secret are required. Paste them in Settings or set GOOGLE_CALENDAR_CLIENT_ID / GOOGLE_CALENDAR_CLIENT_SECRET.",
    );
  }
  pruneOAuthPending();
  const redirectUri = resolveGoogleCalendarOAuthRedirectUri(requestOrigin);
  const state = newId();
  oauthPendingByState.set(state, {
    workspaceId,
    redirectUri,
    expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
  });
  return {
    authorizeUrl: buildGoogleAuthorizeUrl({
      clientId,
      redirectUri,
      state,
    }),
    redirectUri,
  };
}

export async function completeGoogleCalendarOAuth(input: {
  code: string | null;
  state: string | null;
  error?: string | null;
}): Promise<{ ok: boolean; message: string; workspaceId?: string }> {
  if (input.error?.trim()) {
    return { ok: false, message: input.error.trim() };
  }
  const state = input.state?.trim();
  const code = input.code?.trim();
  if (!state || !code) {
    return { ok: false, message: "Missing OAuth code or state." };
  }
  pruneOAuthPending();
  const pending = oauthPendingByState.get(state);
  oauthPendingByState.delete(state);
  if (!pending || pending.expiresAt <= Date.now()) {
    return { ok: false, message: "OAuth state expired. Start Connect again." };
  }

  const row = await getSecretRow(pending.workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  if (!clientId || !clientSecret) {
    return { ok: false, message: "OAuth client credentials are missing." };
  }

  try {
    const tokens = await exchangeGoogleAuthorizationCode({
      clientId,
      clientSecret,
      code,
      redirectUri: pending.redirectUri,
    });
    if (!tokens.refresh_token && !row?.googleCalendarRefreshToken) {
      return {
        ok: false,
        message:
          "Google did not return a refresh token. Revoke BacksterOS access in Google Account → Security → Third-party access, then Connect again.",
      };
    }
    const refreshToken =
      tokens.refresh_token?.trim() ||
      row?.googleCalendarRefreshToken?.trim() ||
      null;
    const expiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000)
      : null;
    const client = new GoogleCalendarClient(tokens.access_token);
    const accountEmail = await client.getAccountEmail();

    await db
      .insert(workspaceIntegrationSecrets)
      .values({
        workspaceId: pending.workspaceId,
        googleCalendarRefreshToken: refreshToken,
        googleCalendarAccessToken: tokens.access_token,
        googleCalendarAccessTokenExpiresAt: expiresAt,
        googleCalendarAccountEmail: accountEmail,
      })
      .onConflictDoUpdate({
        target: workspaceIntegrationSecrets.workspaceId,
        set: {
          googleCalendarRefreshToken: refreshToken,
          googleCalendarAccessToken: tokens.access_token,
          googleCalendarAccessTokenExpiresAt: expiresAt,
          googleCalendarAccountEmail: accountEmail,
          updatedAt: new Date(),
        },
      });

    return {
      ok: true,
      message: accountEmail
        ? `Connected as ${accountEmail}. You can close this window.`
        : "Google Calendar connected. You can close this window.",
      workspaceId: pending.workspaceId,
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "OAuth token exchange failed.";
    return { ok: false, message };
  }
}

async function persistAccessToken(
  workspaceId: string,
  accessToken: string,
  expiresAt: Date | null,
  accountEmail?: string | null,
): Promise<void> {
  await db
    .update(workspaceIntegrationSecrets)
    .set({
      googleCalendarAccessToken: accessToken,
      googleCalendarAccessTokenExpiresAt: expiresAt,
      ...(accountEmail !== undefined
        ? { googleCalendarAccountEmail: accountEmail }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId));
}

export async function getGoogleCalendarAccessToken(
  workspaceId: string,
): Promise<string> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  const refreshToken = row?.googleCalendarRefreshToken?.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Google Calendar is not connected.");
  }

  const existing = row?.googleCalendarAccessToken?.trim();
  const expiresAt = row?.googleCalendarAccessTokenExpiresAt;
  if (
    existing &&
    expiresAt &&
    expiresAt.getTime() - ACCESS_TOKEN_SKEW_MS > Date.now()
  ) {
    return existing;
  }

  const tokens = await refreshGoogleAccessToken({
    clientId,
    clientSecret,
    refreshToken,
  });
  const nextExpires = tokens.expires_in
    ? new Date(Date.now() + tokens.expires_in * 1000)
    : null;
  await persistAccessToken(workspaceId, tokens.access_token, nextExpires);
  return tokens.access_token;
}

export async function testGoogleCalendarConnection(
  workspaceId: string,
): Promise<GoogleCalendarTestConnectionResult> {
  try {
    const accessToken = await getGoogleCalendarAccessToken(workspaceId);
    const client = new GoogleCalendarClient(accessToken);
    const [calendars, accountEmail] = await Promise.all([
      client.listCalendars(),
      client.getAccountEmail(),
    ]);
    if (accountEmail) {
      await persistAccessToken(
        workspaceId,
        accessToken,
        (
          await getSecretRow(workspaceId)
        )?.googleCalendarAccessTokenExpiresAt ?? null,
        accountEmail,
      );
    }
    return {
      ok: true,
      error: null,
      accountEmail,
      calendarCount: calendars.length,
    };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof GoogleCalendarApiError || error instanceof Error
          ? error.message
          : "Google Calendar connection test failed.",
      accountEmail: null,
      calendarCount: null,
    };
  }
}

export async function listGoogleCalendars(
  workspaceId: string,
): Promise<GoogleCalendarCalendarSummary[]> {
  const row = await getSecretRow(workspaceId);
  const selected = new Set(selectedCalendarIds(row));
  const accessToken = await getGoogleCalendarAccessToken(workspaceId);
  const client = new GoogleCalendarClient(accessToken);
  const calendars = await client.listCalendars();
  return calendars.map((entry) => {
    const id = entry.id;
    const isPrimary = Boolean(entry.primary);
    return {
      id,
      summary: entry.summary?.trim() || id,
      primary: isPrimary,
      selected: selected.size === 0 ? isPrimary : selected.has(id),
    };
  });
}

function mapEventTimes(event: GoogleCalendarEvent): {
  allDay: boolean;
  startAt: Date | null;
  endAt: Date | null;
  startDate: string | null;
  endDate: string | null;
} {
  const startDate = event.start?.date?.trim() || null;
  const endDate = event.end?.date?.trim() || null;
  if (startDate) {
    return {
      allDay: true,
      startAt: new Date(`${startDate}T00:00:00.000Z`),
      endAt: endDate ? new Date(`${endDate}T00:00:00.000Z`) : null,
      startDate,
      endDate,
    };
  }
  const startAt = event.start?.dateTime
    ? new Date(event.start.dateTime)
    : null;
  const endAt = event.end?.dateTime ? new Date(event.end.dateTime) : null;
  return {
    allDay: false,
    startAt:
      startAt && !Number.isNaN(startAt.getTime()) ? startAt : null,
    endAt: endAt && !Number.isNaN(endAt.getTime()) ? endAt : null,
    startDate: null,
    endDate: null,
  };
}

/**
 * One Google Calendar sync per workspace at a time. A trigger that lands
 * mid-run (webhook, scheduler, Settings → Sync) queues one rerun instead of
 * being dropped, so a change Google reports during a sync is never lost.
 */
export const googleCalendarSyncGate = createSyncGate();

/**
 * Rolling-window sync. Local-core pulls events but does not register watches;
 * cloud-core owns push channels + renewals. Never throws.
 */
export async function syncGoogleCalendar(
  workspaceId: string,
): Promise<GoogleCalendarSyncResult> {
  try {
    return await syncGoogleCalendarOrThrow(workspaceId);
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "Google Calendar sync failed.",
      upserted: 0,
      removed: 0,
      calendarCount: 0,
      lastSyncedAt: null,
    };
  }
}

/**
 * Same as {@link syncGoogleCalendar} but rethrows Google API errors so the
 * safety-net scheduler can back off on 429 / 5xx.
 */
export async function syncGoogleCalendarOrThrow(
  workspaceId: string,
): Promise<GoogleCalendarSyncResult> {
  return googleCalendarSyncGate.run(workspaceId, () =>
    syncGoogleCalendarUnlocked(workspaceId),
  );
}

async function syncGoogleCalendarUnlocked(
  workspaceId: string,
): Promise<GoogleCalendarSyncResult> {
  const row = await getSecretRow(workspaceId);
  const accessToken = await getGoogleCalendarAccessToken(workspaceId);
  const client = new GoogleCalendarClient(accessToken);
  const calendars = await client.listCalendars();
  const selected = selectedCalendarIds(row);
  const targets =
    selected.length > 0
      ? calendars.filter((cal) => selected.includes(cal.id))
      : calendars.filter((cal) => cal.primary);
  const effectiveTargets =
    targets.length > 0
      ? targets
      : calendars.slice(0, 1).filter((cal) => Boolean(cal.id));

  const now = Date.now();
  const timeMin = new Date(
    now - DEFAULT_SYNC_PAST_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const timeMax = new Date(
    now + DEFAULT_SYNC_FUTURE_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  let upserted = 0;
  let changed = 0;
  let lastChangedId: string | null = null;
  const seenIds = new Set<string>();
  // Google bumps an event's etag on every change: an unchanged etag means
  // nothing to write. Skipping those keeps updated_at stable, so replication
  // only ships events that actually changed (was all ~100 every sync).
  const knownEtags = new Map(
    (
      await db
        .select({
          id: externalCalendarEvents.id,
          etag: externalCalendarEvents.etag,
        })
        .from(externalCalendarEvents)
        .where(
          and(
            eq(externalCalendarEvents.workspaceId, workspaceId),
            eq(externalCalendarEvents.provider, GOOGLE_CALENDAR_PROVIDER),
            isNull(externalCalendarEvents.deletedAt),
          ),
        )
    ).map((row) => [row.id, row.etag]),
  );

  for (const calendar of effectiveTargets) {
    const events = await client.listEvents({
      calendarId: calendar.id,
      timeMin,
      timeMax,
    });
    for (const event of events) {
      const externalId = event.id?.trim();
      if (!externalId) continue;
      if (event.status === "cancelled") continue;
      const times = mapEventTimes(event);
      if (!times.startAt && !times.startDate) continue;
      const id = externalCalendarEventId(
        workspaceId,
        GOOGLE_CALENDAR_PROVIDER,
        calendar.id,
        externalId,
      );
      seenIds.add(id);
      upserted += 1;
      const etag = event.etag?.trim() || null;
      if (etag && knownEtags.get(id) === etag) continue;
      changed += 1;
      lastChangedId = id;
      const title = event.summary?.trim() || "(No title)";
      const location = resolveGoogleCalendarEventLocation(event);
      await db
        .insert(externalCalendarEvents)
        .values({
          id,
          workspaceId,
          provider: GOOGLE_CALENDAR_PROVIDER,
          calendarId: calendar.id,
          externalId,
          icalUid: event.iCalUID?.trim() || null,
          title,
          description: event.description?.trim() || null,
          location,
          status: event.status?.trim() || null,
          htmlLink: event.htmlLink?.trim() || null,
          startAt: times.startAt,
          endAt: times.endAt,
          allDay: times.allDay,
          startDate: times.startDate,
          endDate: times.endDate,
          etag: event.etag?.trim() || null,
          raw: event,
          deletedAt: null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: externalCalendarEvents.id,
          set: {
            icalUid: event.iCalUID?.trim() || null,
            title,
            description: event.description?.trim() || null,
            location,
            status: event.status?.trim() || null,
            htmlLink: event.htmlLink?.trim() || null,
            startAt: times.startAt,
            endAt: times.endAt,
            allDay: times.allDay,
            startDate: times.startDate,
            endDate: times.endDate,
            etag: event.etag?.trim() || null,
            raw: event,
            deletedAt: null,
            updatedAt: new Date(),
          },
        });
      await updateLinkedMeetingSchedule(db, workspaceId, id, {
        title,
        location,
        startAt: times.startAt,
        endAt: times.endAt,
      });
    }
  }

  // Soft-delete previously synced Google events in the window that vanished.
  // Keep series masters: listEvents uses singleEvents=true so masters never
  // appear in seenIds, but Firm Repeat hydrate fans in RRULE from them.
  const existing = await db
    .select({
      id: externalCalendarEvents.id,
      raw: externalCalendarEvents.raw,
    })
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.workspaceId, workspaceId),
        eq(externalCalendarEvents.provider, GOOGLE_CALENDAR_PROVIDER),
        isNull(externalCalendarEvents.deletedAt),
        or(
          and(
            gte(externalCalendarEvents.startAt, new Date(timeMin)),
            lte(externalCalendarEvents.startAt, new Date(timeMax)),
          ),
          and(
            isNull(externalCalendarEvents.startAt),
            gte(externalCalendarEvents.startDate, timeMin.slice(0, 10)),
            lte(externalCalendarEvents.startDate, timeMax.slice(0, 10)),
          ),
        ),
      ),
    );

  let removed = 0;
  const nowDate = new Date();
  for (const rowEvent of existing) {
    if (seenIds.has(rowEvent.id)) continue;
    if (recurrenceFromRaw(rowEvent.raw)) continue;
    await db
      .update(externalCalendarEvents)
      .set({ deletedAt: nowDate, updatedAt: nowDate })
      .where(eq(externalCalendarEvents.id, rowEvent.id));
    removed += 1;
    lastChangedId = rowEvent.id;
  }

  const lastSyncedAt = new Date();
  await db
    .update(workspaceIntegrationSecrets)
    .set({
      googleCalendarLastSyncedAt: lastSyncedAt,
      updatedAt: lastSyncedAt,
    })
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId));

  // One wake per run (not per event): open shells on this core get a
  // `meeting` update now, and the peer pulls the rows and tells its shells.
  // The entity id is what makes the peer publish SSE after its pull.
  if (lastChangedId) {
    const entityId = lastChangedId;
    const [{ publishWorkspaceUpdatedFromSyncEvent }, { notifyPeerOfEntityWrite }] =
      await Promise.all([
        import("./core-replication/sync-event-live-publish.js"),
        import("./core-replication/nudge.js"),
      ]);
    publishWorkspaceUpdatedFromSyncEvent(workspaceId, {
      entity: "meeting",
      entityId,
      operation: "upsert",
      payload: {},
    });
    notifyPeerOfEntityWrite({
      workspaceId,
      entity: "meeting",
      entityId,
      reason: "google-calendar-sync",
    });
  }

  // Cloud only: renew watches off the request path so Sync / refresh returns
  // as soon as events are written. Local-core never creates competing channels.
  if (shouldManageGoogleCalendarWatches()) {
    void ensureGoogleCalendarWatches(
      workspaceId,
      effectiveTargets.map((cal) => cal.id),
      client,
    ).catch((error) => {
      console.warn(
        "[google-calendar] watch ensure failed:",
        error instanceof Error ? error.message : error,
      );
    });
  }

  return {
    ok: true,
    error: null,
    upserted,
    removed,
    calendarCount: effectiveTargets.length,
    lastSyncedAt: lastSyncedAt.toISOString(),
  };
}

async function persistWatchChannels(
  workspaceId: string,
  channels: GoogleCalendarWatchChannel[],
): Promise<void> {
  await db
    .update(workspaceIntegrationSecrets)
    .set({
      googleCalendarWatchChannels: channels,
      updatedAt: new Date(),
    })
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId));
}

export async function stopGoogleCalendarWatches(
  workspaceId: string,
  client?: GoogleCalendarClient,
): Promise<void> {
  const row = await getSecretRow(workspaceId);
  const channels = parseWatchChannels(row?.googleCalendarWatchChannels);
  if (channels.length === 0) return;

  let api = client;
  if (!api) {
    try {
      const accessToken = await getGoogleCalendarAccessToken(workspaceId);
      api = new GoogleCalendarClient(accessToken);
    } catch {
      await persistWatchChannels(workspaceId, []);
      return;
    }
  }

  for (const channel of channels) {
    try {
      await api.stopChannel({
        channelId: channel.channelId,
        resourceId: channel.resourceId,
      });
    } catch {
      // Best-effort stop.
    }
  }
  await persistWatchChannels(workspaceId, []);
}

export async function ensureGoogleCalendarWatches(
  workspaceId: string,
  calendarIds: string[],
  client?: GoogleCalendarClient,
): Promise<{ ok: boolean; error: string | null; channelCount: number }> {
  if (!shouldManageGoogleCalendarWatches()) {
    return {
      ok: true,
      error: null,
      channelCount: 0,
    };
  }

  const webhookUrl = googleCalendarWebhookUrl();
  if (!webhookUrl) {
    return {
      ok: false,
      error:
        "Push needs a public HTTPS API URL (set GOOGLE_CALENDAR_WEBHOOK_BASE_URL, e.g. https://agent.backsteros.com).",
      channelCount: 0,
    };
  }

  const row = await getSecretRow(workspaceId);
  const existing = parseWatchChannels(row?.googleCalendarWatchChannels);
  let api = client;
  if (!api) {
    const accessToken = await getGoogleCalendarAccessToken(workspaceId);
    api = new GoogleCalendarClient(accessToken);
  }

  const wanted = new Set(calendarIds.filter(Boolean));
  const now = Date.now();
  const next: GoogleCalendarWatchChannel[] = [];
  const keptIds = new Set<string>();

  for (const channel of existing) {
    const exp = Date.parse(channel.expiration);
    const expired = Number.isFinite(exp) && exp <= now + WATCH_RENEW_WITHIN_MS;
    const stillWanted = wanted.has(channel.calendarId);
    // Missing/mismatched address → stop and recreate (replaces Mac-era channels
    // that pointed at api.local / Tailscale once cloud owns the webhook URL).
    const addressMismatch =
      !channel.address || channel.address !== webhookUrl;
    if (!stillWanted || expired || addressMismatch) {
      try {
        await api.stopChannel({
          channelId: channel.channelId,
          resourceId: channel.resourceId,
        });
      } catch {
        // ignore
      }
      continue;
    }
    next.push(channel);
    keptIds.add(channel.calendarId);
  }

  for (const calendarId of wanted) {
    if (keptIds.has(calendarId)) continue;
    const channelId = newId();
    const token = randomBytes(24).toString("base64url");
    try {
      const created = await api.watchEvents({
        calendarId,
        channelId,
        address: webhookUrl,
        token,
        expirationMs: now + WATCH_TTL_MS,
      });
      if (!created.resourceId) {
        throw new Error("Google watch response missing resourceId");
      }
      const expiration =
        created.expiration && /^\d+$/.test(created.expiration)
          ? new Date(Number(created.expiration)).toISOString()
          : created.expiration ||
            new Date(now + WATCH_TTL_MS).toISOString();
      next.push({
        calendarId,
        channelId: created.channelId,
        resourceId: created.resourceId,
        expiration,
        token,
        address: webhookUrl,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to create watch channel";
      await persistWatchChannels(workspaceId, next);
      return { ok: false, error: message, channelCount: next.length };
    }
  }

  await persistWatchChannels(workspaceId, next);
  return { ok: true, error: null, channelCount: next.length };
}

/**
 * Google Calendar push webhook. Ack fast; sync in the background.
 * Headers: X-Goog-Channel-ID, X-Goog-Channel-Token, X-Goog-Resource-State.
 */
export async function handleGoogleCalendarWebhook(input: {
  channelId: string | null;
  channelToken: string | null;
  resourceState: string | null;
}): Promise<{ ok: boolean; status: 200 | 401 | 404 }> {
  const channelId = input.channelId?.trim();
  const channelToken = input.channelToken?.trim();
  if (!channelId || !channelToken) {
    return { ok: false, status: 401 };
  }

  // Google may deliver the initial sync before our watch response is persisted.
  if (input.resourceState === "sync") {
    return { ok: true, status: 200 };
  }

  const rows = await db
    .select({
      workspaceId: workspaceIntegrationSecrets.workspaceId,
      googleCalendarWatchChannels:
        workspaceIntegrationSecrets.googleCalendarWatchChannels,
    })
    .from(workspaceIntegrationSecrets);

  let workspaceId: string | null = null;
  for (const row of rows) {
    const channels = parseWatchChannels(row.googleCalendarWatchChannels);
    const match = channels.find(
      (channel) =>
        channel.channelId === channelId && channel.token === channelToken,
    );
    if (match) {
      workspaceId = row.workspaceId;
      break;
    }
  }

  if (!workspaceId) {
    return { ok: false, status: 404 };
  }

  const targetWorkspaceId = workspaceId;
  void syncGoogleCalendar(targetWorkspaceId).catch((error) => {
    console.warn(
      "[google-calendar] webhook sync failed:",
      error instanceof Error ? error.message : error,
    );
  });

  return { ok: true, status: 200 };
}

function recurringEventIdFromRaw(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = (raw as Record<string, unknown>).recurringEventId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function recurrenceFromRaw(raw: unknown): string[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = (raw as Record<string, unknown>).recurrence;
  if (!Array.isArray(value)) return null;
  const lines = value.filter(
    (line): line is string => typeof line === "string" && line.trim().length > 0,
  );
  return lines.length > 0 ? lines : null;
}

function organizerFromRaw(raw: unknown): {
  email: string | null;
  displayName: string | null;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { email: null, displayName: null };
  }
  const organizer = (raw as { organizer?: unknown }).organizer;
  if (!organizer || typeof organizer !== "object" || Array.isArray(organizer)) {
    return { email: null, displayName: null };
  }
  const emailRaw = (organizer as { email?: unknown }).email;
  const nameRaw = (organizer as { displayName?: unknown }).displayName;
  const email =
    typeof emailRaw === "string" && emailRaw.trim()
      ? emailRaw.trim()
      : null;
  const displayName =
    typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim() : null;
  return { email, displayName };
}

function toExternalEvent(
  row: typeof externalCalendarEvents.$inferSelect,
  linkedMeetingId: string | null = null,
  recurrence: string[] | null = recurrenceFromRaw(row.raw),
): ExternalCalendarEvent {
  const organizer = organizerFromRaw(row.raw);
  return {
    id: row.id,
    provider: row.provider,
    calendarId: row.calendarId,
    externalId: row.externalId,
    icalUid: row.icalUid?.trim() || null,
    recurringEventId: recurringEventIdFromRaw(row.raw),
    title: row.title,
    description: row.description,
    location: row.location,
    status: row.status,
    htmlLink: row.htmlLink,
    startAt: row.startAt?.toISOString() ?? null,
    endAt: row.endAt?.toISOString() ?? null,
    allDay: row.allDay,
    startDate: row.startDate,
    endDate: row.endDate,
    updatedAt: row.updatedAt.toISOString(),
    linkedMeetingId,
    organizerEmail: organizer.email,
    organizerDisplayName: organizer.displayName,
    recurrence,
  };
}

export async function listExternalCalendarEvents(
  workspaceId: string,
  query: ListExternalCalendarEventsQuery = {},
): Promise<ExternalCalendarEvent[]> {
  const filters = [
    eq(externalCalendarEvents.workspaceId, workspaceId),
    isNull(externalCalendarEvents.deletedAt),
  ];
  if (query.provider?.trim()) {
    filters.push(eq(externalCalendarEvents.provider, query.provider.trim()));
  }
  if (query.icalUid?.trim()) {
    filters.push(eq(externalCalendarEvents.icalUid, query.icalUid.trim()));
  }
  if (query.from) {
    const from = new Date(query.from);
    filters.push(
      or(
        gte(externalCalendarEvents.startAt, from),
        and(
          isNull(externalCalendarEvents.startAt),
          gte(externalCalendarEvents.startDate, query.from.slice(0, 10)),
        ),
      )!,
    );
  }
  if (query.to) {
    const to = new Date(query.to);
    filters.push(
      or(
        lte(externalCalendarEvents.startAt, to),
        and(
          isNull(externalCalendarEvents.startAt),
          lte(externalCalendarEvents.startDate, query.to.slice(0, 10)),
        ),
      )!,
    );
  }

  const rows = await db
    .select()
    .from(externalCalendarEvents)
    .where(and(...filters))
    .orderBy(
      sql`coalesce(${externalCalendarEvents.startAt}, (${externalCalendarEvents.startDate} || 'T00:00:00Z')::timestamptz) asc`,
    );

  const linkedByEventId = new Map<string, string>();
  if (rows.length > 0) {
    const links = await db
      .select({
        meetingId: meetings.id,
        externalCalendarEventId: meetings.externalCalendarEventId,
      })
      .from(meetings)
      .where(
        and(
          eq(meetings.workspaceId, workspaceId),
          isNull(meetings.deletedAt),
          inArray(
            meetings.externalCalendarEventId,
            rows.map((row) => row.id),
          ),
        ),
      );
    for (const link of links) {
      if (link.externalCalendarEventId) {
        linkedByEventId.set(link.externalCalendarEventId, link.meetingId);
      }
    }
  }

  return rows.map((row) =>
    toExternalEvent(row, linkedByEventId.get(row.id) ?? null),
  );
}

export async function getExternalCalendarEvent(
  workspaceId: string,
  eventId: string,
): Promise<ExternalCalendarEvent | null> {
  const trimmedId = eventId.trim();
  if (!trimmedId) return null;

  const [row] = await db
    .select()
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.id, trimmedId),
        eq(externalCalendarEvents.workspaceId, workspaceId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);
  if (!row) return null;

  const [link] = await db
    .select({ meetingId: meetings.id })
    .from(meetings)
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        eq(meetings.externalCalendarEventId, row.id),
        isNull(meetings.deletedAt),
      ),
    )
    .limit(1);

  let recurrence = recurrenceFromRaw(row.raw);
  const masterId = recurringEventIdFromRaw(row.raw);
  if (
    !recurrence &&
    masterId &&
    row.provider === GOOGLE_CALENDAR_PROVIDER &&
    row.calendarId?.trim()
  ) {
    // Prefer a locally synced master (live, then soft-deleted) before Google.
    const masterRows = await db
      .select()
      .from(externalCalendarEvents)
      .where(
        and(
          eq(externalCalendarEvents.workspaceId, workspaceId),
          eq(externalCalendarEvents.provider, GOOGLE_CALENDAR_PROVIDER),
          eq(externalCalendarEvents.calendarId, row.calendarId),
          eq(externalCalendarEvents.externalId, masterId),
        ),
      )
      .limit(2);
    const liveMaster = masterRows.find((candidate) => candidate.deletedAt == null);
    const deletedMaster = masterRows.find((candidate) => candidate.deletedAt != null);
    recurrence = recurrenceFromRaw(liveMaster?.raw ?? null);

    if (!recurrence) {
      try {
        const accessToken = await getGoogleCalendarAccessToken(workspaceId);
        const client = new GoogleCalendarClient(accessToken);
        const master = await client.getEvent({
          calendarId: row.calendarId,
          eventId: masterId,
        });
        const lines = Array.isArray(master.recurrence)
          ? master.recurrence.filter(
              (line): line is string =>
                typeof line === "string" && line.trim().length > 0,
            )
          : [];
        recurrence = lines.length > 0 ? lines : null;
      } catch {
        recurrence = null;
      }
    }

    if (!recurrence) {
      recurrence = recurrenceFromRaw(deletedMaster?.raw ?? null);
    }
  }

  return toExternalEvent(row, link?.meetingId ?? null, recurrence);
}

export type UpdateExternalCalendarEventPatch = {
  title?: string;
  startAt?: string;
  endAt?: string | null;
  startDate?: string;
  endDate?: string | null;
  allDay?: boolean;
  description?: string | null;
  location?: string | null;
};

/**
 * Patch title, schedule, description, and/or location on a synced external calendar event.
 * Writes through to Google when the row is a Google event.
 */
export async function updateExternalCalendarEvent(
  workspaceId: string,
  eventId: string,
  patch: UpdateExternalCalendarEventPatch,
): Promise<ExternalCalendarEvent | null> {
  const trimmedId = eventId.trim();
  if (!trimmedId) return null;

  const [external] = await db
    .select()
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.id, trimmedId),
        eq(externalCalendarEvents.workspaceId, workspaceId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);
  if (!external) return null;

  const nextAllDay =
    patch.allDay !== undefined ? patch.allDay : external.allDay;
  const titleTouched = patch.title !== undefined;
  const nextTitle = !titleTouched
    ? external.title
    : (patch.title ?? "").trim() || external.title;
  const descriptionTouched = patch.description !== undefined;
  const nextDescription = !descriptionTouched
    ? external.description
    : patch.description == null
      ? null
      : patch.description.trim() || null;
  const locationTouched = patch.location !== undefined;
  const nextLocation = !locationTouched
    ? external.location
    : patch.location == null
      ? null
      : patch.location.trim() || null;

  let start:
    | { date?: string; dateTime?: string }
    | undefined;
  let end: { date?: string; dateTime?: string } | undefined;
  const scheduleTouched =
    patch.startAt !== undefined ||
    patch.endAt !== undefined ||
    patch.startDate !== undefined ||
    patch.endDate !== undefined ||
    patch.allDay !== undefined;

  if (scheduleTouched) {
    if (nextAllDay) {
      const startDate =
        patch.startDate?.trim() ||
        external.startDate?.trim() ||
        (patch.startAt
          ? new Date(patch.startAt).toISOString().slice(0, 10)
          : external.startAt?.toISOString().slice(0, 10) || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
        throw new Error("All-day events need a valid start date");
      }
      let endDate =
        patch.endDate === null
          ? null
          : patch.endDate?.trim() ||
            external.endDate?.trim() ||
            null;
      if (endDate && endDate <= startDate) {
        const next = new Date(`${startDate}T00:00:00.000Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        endDate = next.toISOString().slice(0, 10);
      }
      if (!endDate) {
        const next = new Date(`${startDate}T00:00:00.000Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        endDate = next.toISOString().slice(0, 10);
      }
      start = { date: startDate };
      end = { date: endDate };
    } else {
      const startIso =
        patch.startAt?.trim() ||
        external.startAt?.toISOString() ||
        "";
      const startAt = new Date(startIso);
      if (!startIso || Number.isNaN(startAt.getTime())) {
        throw new Error("Timed events need a valid start time");
      }
      const endIso =
        patch.endAt === null
          ? null
          : patch.endAt?.trim() ||
            external.endAt?.toISOString() ||
            null;
      const endAt =
        endIso && !Number.isNaN(new Date(endIso).getTime())
          ? new Date(endIso)
          : new Date(startAt.getTime() + 60 * 60 * 1000);
      start = { dateTime: startAt.toISOString() };
      end = { dateTime: endAt.toISOString() };
    }
  }

  if (
    !titleTouched &&
    !scheduleTouched &&
    !descriptionTouched &&
    !locationTouched
  ) {
    return getExternalCalendarEvent(workspaceId, external.id);
  }

  let patchedRaw = external.raw;
  let nextEtag = external.etag;
  let nextHtmlLink = external.htmlLink;
  let times = {
    allDay: external.allDay,
    startAt: external.startAt,
    endAt: external.endAt,
    startDate: external.startDate,
    endDate: external.endDate,
  };

  if (
    external.provider === GOOGLE_CALENDAR_PROVIDER &&
    external.calendarId?.trim() &&
    external.externalId?.trim()
  ) {
    const accessToken = await getGoogleCalendarAccessToken(workspaceId);
    const client = new GoogleCalendarClient(accessToken);
    const patched = await client.patchEvent({
      calendarId: external.calendarId,
      eventId: external.externalId,
      ...(titleTouched ? { summary: nextTitle } : {}),
      ...(scheduleTouched && start && end ? { start, end } : {}),
      ...(descriptionTouched
        ? { description: nextDescription }
        : {}),
      // Empty string clears the Google location field.
      ...(locationTouched ? { location: nextLocation ?? "" } : {}),
      sendUpdates: "none",
    });
    patchedRaw = patched;
    nextEtag = patched.etag?.trim() || null;
    nextHtmlLink = patched.htmlLink?.trim() || external.htmlLink;
    times = mapEventTimes(patched);
  } else if (scheduleTouched && start && end) {
    if (start.date) {
      times = {
        allDay: true,
        startAt: new Date(`${start.date}T00:00:00.000Z`),
        endAt: end.date ? new Date(`${end.date}T00:00:00.000Z`) : null,
        startDate: start.date,
        endDate: end.date ?? null,
      };
    } else if (start.dateTime) {
      const startAt = new Date(start.dateTime);
      const endAt = end.dateTime ? new Date(end.dateTime) : null;
      times = {
        allDay: false,
        startAt,
        endAt,
        startDate: null,
        endDate: null,
      };
    }
  }

  // The new etag makes the next Google sync skip this event, so the linked
  // meeting has to change here too.
  await db.transaction(async (tx) => {
    await tx
      .update(externalCalendarEvents)
      .set({
        title: nextTitle,
        description: nextDescription,
        location: nextLocation,
        allDay: times.allDay,
        startAt: times.startAt,
        endAt: times.endAt,
        startDate: times.startDate,
        endDate: times.endDate,
        etag: nextEtag,
        htmlLink: nextHtmlLink,
        raw: patchedRaw,
        updatedAt: new Date(),
      })
      .where(eq(externalCalendarEvents.id, external.id));
    await updateLinkedMeetingSchedule(tx, workspaceId, external.id, {
      title: nextTitle,
      location: nextLocation,
      startAt: times.startAt,
      endAt: times.endAt,
    });
  });

  return getExternalCalendarEvent(workspaceId, external.id);
}

/** Google owns schedule for linked Backster note shells (ADR-037). */
async function updateLinkedMeetingSchedule(
  executor: DbExecutor,
  workspaceId: string,
  externalEventId: string,
  schedule: Pick<
    typeof meetings.$inferSelect,
    "title" | "location" | "startAt" | "endAt"
  >,
): Promise<void> {
  await executor
    .update(meetings)
    .set({ ...schedule, updatedAt: new Date() })
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        eq(meetings.externalCalendarEventId, externalEventId),
        isNull(meetings.deletedAt),
      ),
    );
}

type LinkedMeetingSchedule = {
  title: string;
  startAt: Date | null;
  endAt: Date | null;
  location: string | null;
  externalCalendarEventId: string | null;
};

/**
 * Mirror linked meeting title/schedule into `external_calendar_events` immediately
 * so clients do not wait on the Google API round-trip.
 */
export async function mirrorLinkedMeetingScheduleLocally(
  workspaceId: string,
  meeting: LinkedMeetingSchedule,
): Promise<typeof externalCalendarEvents.$inferSelect | null> {
  const linkId = meeting.externalCalendarEventId?.trim();
  if (!linkId || !meeting.startAt) return null;

  const [external] = await db
    .select()
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.id, linkId),
        eq(externalCalendarEvents.workspaceId, workspaceId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);
  if (!external) return null;

  const endAt =
    meeting.endAt && !Number.isNaN(meeting.endAt.getTime())
      ? meeting.endAt
      : new Date(meeting.startAt.getTime() + 60 * 60 * 1000);

  let startAt = meeting.startAt;
  let endAtValue: Date | null = endAt;
  let allDay = external.allDay;
  let startDate = external.startDate;
  let endDate = external.endDate;
  if (external.allDay) {
    startDate = meeting.startAt.toISOString().slice(0, 10);
    endDate = endAt.toISOString().slice(0, 10);
    if (endDate <= startDate) {
      const next = new Date(`${startDate}T00:00:00.000Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      endDate = next.toISOString().slice(0, 10);
    }
    startAt = meeting.startAt;
    endAtValue = endAt;
    allDay = true;
  } else {
    startDate = null;
    endDate = null;
    allDay = false;
  }

  const [updated] = await db
    .update(externalCalendarEvents)
    .set({
      title: meeting.title,
      location: meeting.location,
      startAt,
      endAt: endAtValue,
      allDay,
      startDate,
      endDate,
      updatedAt: new Date(),
    })
    .where(eq(externalCalendarEvents.id, external.id))
    .returning();
  return updated ?? null;
}

/**
 * Resolve Backster contact ids to bare emails (primary / first labeled address).
 * Contacts without an email are skipped.
 */
export async function resolveAttendeeEmailsForGoogle(
  workspaceId: string,
  attendeeContactIds: readonly string[],
): Promise<string[]> {
  const ids = [
    ...new Set(
      attendeeContactIds
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ];
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: contacts.id,
      email: contacts.email,
      emails: contacts.emails,
    })
    .from(contacts)
    .where(
      and(
        eq(contacts.workspaceId, workspaceId),
        inArray(contacts.id, ids),
        isNull(contacts.deletedAt),
      ),
    );
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const emails: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) continue;
    const email = primaryEmailForContact(row);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    emails.push(email);
  }
  return emails;
}

export type SyncMeetingAttendeesToGoogleInput = {
  externalCalendarEventId: string;
  attendeeContactIds: readonly string[];
  /** Contact ids on the meeting before this write — used to preserve Google-only guests. */
  previousAttendeeContactIds?: readonly string[];
};

/**
 * Push Backster meeting attendees onto the linked Google event without emailing them
 * (`sendUpdates=none`). Best-effort: missing Google link / OAuth / emails are no-ops.
 */
export async function syncMeetingAttendeesToGoogleCalendar(
  workspaceId: string,
  input: SyncMeetingAttendeesToGoogleInput,
): Promise<{ synced: boolean; attendeeCount: number }> {
  const linkId = input.externalCalendarEventId.trim();
  if (!linkId) return { synced: false, attendeeCount: 0 };

  const [external] = await db
    .select()
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.id, linkId),
        eq(externalCalendarEvents.workspaceId, workspaceId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);
  const calendarId = external?.calendarId?.trim() || "";
  const eventId = external?.externalId?.trim() || "";
  if (!calendarId || !eventId) return { synced: false, attendeeCount: 0 };

  const [nextEmails, previousEmails] = await Promise.all([
    resolveAttendeeEmailsForGoogle(workspaceId, input.attendeeContactIds),
    resolveAttendeeEmailsForGoogle(
      workspaceId,
      input.previousAttendeeContactIds ?? [],
    ),
  ]);

  const existing = attendeesFromRaw(external.raw);
  const attendees = mergeGoogleAttendees({
    existing,
    previousBacksterEmails: previousEmails,
    nextBacksterEmails: nextEmails,
  });

  // Avoid a no-op Google write when nothing guest-related changed.
  const before = existing
    .map((attendee) => parseBareEmailAddress(attendee.email ?? ""))
    .filter((email) => email.includes("@"))
    .sort();
  const after = attendees
    .map((attendee) => parseBareEmailAddress(attendee.email ?? ""))
    .filter((email) => email.includes("@"))
    .sort();
  if (
    before.length === after.length &&
    before.every((email, index) => email === after[index])
  ) {
    return { synced: false, attendeeCount: after.length };
  }

  const accessToken = await getGoogleCalendarAccessToken(workspaceId);
  const client = new GoogleCalendarClient(accessToken);
  const patched = await client.patchEvent({
    calendarId,
    eventId,
    attendees,
    sendUpdates: "none",
  });

  await db
    .update(externalCalendarEvents)
    .set({
      etag: patched.etag?.trim() || null,
      htmlLink: patched.htmlLink?.trim() || external.htmlLink,
      raw: patched,
      updatedAt: new Date(),
    })
    .where(eq(externalCalendarEvents.id, external.id));

  return { synced: true, attendeeCount: attendees.length };
}

/**
 * Push title / start / end / location from a linked Backster meeting to Google.
 * Prefer {@link mirrorLinkedMeetingScheduleLocally} first so the UI stays snappy;
 * this call updates etag/raw after Google accepts.
 */
export async function pushLinkedMeetingScheduleToGoogle(
  workspaceId: string,
  meeting: LinkedMeetingSchedule,
): Promise<void> {
  const linkId = meeting.externalCalendarEventId?.trim();
  if (!linkId || !meeting.startAt) return;

  const [external] = await db
    .select()
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.id, linkId),
        eq(externalCalendarEvents.workspaceId, workspaceId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);
  if (!external?.externalId?.trim() || !external.calendarId?.trim()) return;

  const endAt =
    meeting.endAt && !Number.isNaN(meeting.endAt.getTime())
      ? meeting.endAt
      : new Date(meeting.startAt.getTime() + 60 * 60 * 1000);

  let start: { date?: string; dateTime?: string };
  let end: { date?: string; dateTime?: string };
  if (external.allDay) {
    const startDate = meeting.startAt.toISOString().slice(0, 10);
    let endDate = endAt.toISOString().slice(0, 10);
    // Google all-day end is exclusive.
    if (endDate <= startDate) {
      const next = new Date(`${startDate}T00:00:00.000Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      endDate = next.toISOString().slice(0, 10);
    }
    start = { date: startDate };
    end = { date: endDate };
  } else {
    start = { dateTime: meeting.startAt.toISOString() };
    end = { dateTime: endAt.toISOString() };
  }

  const accessToken = await getGoogleCalendarAccessToken(workspaceId);
  const client = new GoogleCalendarClient(accessToken);
  const patched = await client.patchEvent({
    calendarId: external.calendarId,
    eventId: external.externalId,
    summary: meeting.title,
    location: meeting.location,
    start,
    end,
  });

  const times = mapEventTimes(patched);
  await db
    .update(externalCalendarEvents)
    .set({
      title: meeting.title,
      location: meeting.location,
      startAt: times.startAt ?? meeting.startAt,
      endAt: times.endAt ?? endAt,
      allDay: times.allDay,
      startDate: times.startDate,
      endDate: times.endDate,
      etag: patched.etag?.trim() || null,
      htmlLink: patched.htmlLink?.trim() || external.htmlLink,
      raw: patched,
      updatedAt: new Date(),
    })
    .where(eq(externalCalendarEvents.id, external.id));
}

export type DeleteExternalCalendarEventResult = {
  id: string;
  provider: string;
  remoteDeleted: boolean;
  deletedMeetings: (typeof meetings.$inferSelect)[];
};

export type SyncMeetingToGoogleCalendarServiceResult = {
  meeting: typeof meetings.$inferSelect;
  externalCalendarEventId: string;
  alreadySynced: boolean;
  htmlLink: string | null;
};

async function resolveGoogleCalendarWriteTarget(
  workspaceId: string,
): Promise<{ client: GoogleCalendarClient; calendarId: string }> {
  const row = await getSecretRow(workspaceId);
  const accessToken = await getGoogleCalendarAccessToken(workspaceId);
  const client = new GoogleCalendarClient(accessToken);
  const calendars = await client.listCalendars();
  const selected = selectedCalendarIds(row);
  const targets =
    selected.length > 0
      ? calendars.filter((cal) => selected.includes(cal.id))
      : calendars.filter((cal) => cal.primary);
  const effectiveTargets =
    targets.length > 0
      ? targets
      : calendars.slice(0, 1).filter((cal) => Boolean(cal.id));
  const calendarId = effectiveTargets[0]?.id?.trim() || "";
  if (!calendarId) {
    throw new Error("No Google Calendar is available to sync to.");
  }
  return { client, calendarId };
}

/**
 * Create a Google Calendar event for an unlinked Backster meeting and link it.
 * When already linked, returns the existing link without writing schedule
 * (Google is schedule SoR — use Google / sync pull to change times).
 */
export async function syncMeetingToGoogleCalendar(
  workspaceId: string,
  meetingId: string,
): Promise<SyncMeetingToGoogleCalendarServiceResult | null> {
  const trimmedMeetingId = meetingId.trim();
  if (!trimmedMeetingId) return null;

  const [meeting] = await db
    .select()
    .from(meetings)
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        eq(meetings.id, trimmedMeetingId),
        isNull(meetings.deletedAt),
      ),
    )
    .limit(1);
  if (!meeting) return null;

  const existingLink = meeting.externalCalendarEventId?.trim() || null;
  if (existingLink) {
    // Already linked — Google owns schedule; do not re-push from the meeting.
    const [external] = await db
      .select({ htmlLink: externalCalendarEvents.htmlLink })
      .from(externalCalendarEvents)
      .where(
        and(
          eq(externalCalendarEvents.id, existingLink),
          eq(externalCalendarEvents.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    return {
      meeting,
      externalCalendarEventId: existingLink,
      alreadySynced: true,
      htmlLink: external?.htmlLink?.trim() || null,
    };
  }

  if (!meeting.startAt) {
    throw new Error(
      "Meeting needs a start time before syncing to Google Calendar.",
    );
  }

  const endAt =
    meeting.endAt && !Number.isNaN(meeting.endAt.getTime())
      ? meeting.endAt
      : new Date(meeting.startAt.getTime() + 60 * 60 * 1000);

  const { client, calendarId } =
    await resolveGoogleCalendarWriteTarget(workspaceId);
  const attendeeEmails = await resolveAttendeeEmailsForGoogle(
    workspaceId,
    Array.isArray(meeting.attendeeContactIds)
      ? meeting.attendeeContactIds.filter(
          (id): id is string => typeof id === "string",
        )
      : [],
  );
  const created = await client.createEvent({
    calendarId,
    summary: meeting.title.trim() || "Meeting",
    description: meeting.summary?.trim() || null,
    location: meeting.location ?? null,
    start: { dateTime: meeting.startAt.toISOString() },
    end: { dateTime: endAt.toISOString() },
    ...(attendeeEmails.length > 0
      ? {
          attendees: attendeeEmails.map((email) => ({ email })),
          sendUpdates: "none" as const,
        }
      : {}),
  });
  const externalId = created.id?.trim();
  if (!externalId) {
    throw new Error("Google Calendar did not return an event id.");
  }

  const times = mapEventTimes(created);
  const id = externalCalendarEventId(
    workspaceId,
    GOOGLE_CALENDAR_PROVIDER,
    calendarId,
    externalId,
  );
  const title = created.summary?.trim() || meeting.title.trim() || "Meeting";
  const now = new Date();

  await db
    .insert(externalCalendarEvents)
    .values({
      id,
      workspaceId,
      provider: GOOGLE_CALENDAR_PROVIDER,
      calendarId,
      externalId,
      icalUid: created.iCalUID?.trim() || null,
      title,
      description: created.description?.trim() || meeting.summary || null,
      location: created.location?.trim() || meeting.location || null,
      status: created.status?.trim() || null,
      htmlLink: created.htmlLink?.trim() || null,
      startAt: times.startAt ?? meeting.startAt,
      endAt: times.endAt ?? endAt,
      allDay: times.allDay,
      startDate: times.startDate,
      endDate: times.endDate,
      etag: created.etag?.trim() || null,
      raw: created,
      deletedAt: null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: externalCalendarEvents.id,
      set: {
        icalUid: created.iCalUID?.trim() || null,
        title,
        description: created.description?.trim() || meeting.summary || null,
        location: created.location?.trim() || meeting.location || null,
        status: created.status?.trim() || null,
        htmlLink: created.htmlLink?.trim() || null,
        startAt: times.startAt ?? meeting.startAt,
        endAt: times.endAt ?? endAt,
        allDay: times.allDay,
        startDate: times.startDate,
        endDate: times.endDate,
        etag: created.etag?.trim() || null,
        raw: created,
        deletedAt: null,
        updatedAt: now,
      },
    });

  const [updatedMeeting] = await db
    .update(meetings)
    .set({
      externalCalendarEventId: id,
      updatedAt: now,
    })
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        eq(meetings.id, meeting.id),
        isNull(meetings.deletedAt),
      ),
    )
    .returning();

  if (!updatedMeeting) {
    throw new Error("Could not link meeting to Google Calendar event.");
  }

  return {
    meeting: updatedMeeting,
    externalCalendarEventId: id,
    alreadySynced: false,
    htmlLink: created.htmlLink?.trim() || null,
  };
}

export type RecurrenceDeleteScope = "this" | "following" | "series";

/**
 * Truncate RRULE lines so the series ends before `untilExclusive`.
 * Drops COUNT when setting UNTIL (Google rejects both together).
 */
export function truncateRecurrenceBefore(
  recurrence: string[],
  untilExclusive: Date,
  allDay: boolean,
): string[] {
  const untilValue = (() => {
    if (allDay) {
      const day = new Date(
        Date.UTC(
          untilExclusive.getUTCFullYear(),
          untilExclusive.getUTCMonth(),
          untilExclusive.getUTCDate(),
        ),
      );
      day.setUTCDate(day.getUTCDate() - 1);
      const y = day.getUTCFullYear();
      const m = String(day.getUTCMonth() + 1).padStart(2, "0");
      const d = String(day.getUTCDate()).padStart(2, "0");
      return `${y}${m}${d}`;
    }
    const instant = new Date(untilExclusive.getTime() - 1000);
    const iso = instant.toISOString().replace(/[-:]/g, "");
    return `${iso.slice(0, 15)}Z`;
  })();

  return recurrence.map((line) => {
    if (!/^RRULE:/i.test(line)) return line;
    const stripped = line
      .replace(/;COUNT=\d+/gi, "")
      .replace(/;UNTIL=[^;]*/gi, "");
    return `${stripped};UNTIL=${untilValue}`;
  });
}

/**
 * Remove a synced external calendar event from Google (when applicable) and
 * soft-delete the local row(s). Soft-deletes any linked Backster meetings so the
 * agenda stays consistent.
 *
 * `recurrenceDeleteScope`:
 * - `this` — only the opened occurrence (default)
 * - `following` — truncate the series before this occurrence and remove it + later siblings
 * - `series` — delete the Google master and every local sibling with the same iCalUID
 */
export async function deleteExternalCalendarEvent(
  workspaceId: string,
  eventId: string,
  options?: { recurrenceDeleteScope?: RecurrenceDeleteScope | null },
): Promise<DeleteExternalCalendarEventResult | null> {
  const trimmedId = eventId.trim();
  if (!trimmedId) return null;

  const [external] = await db
    .select()
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.id, trimmedId),
        eq(externalCalendarEvents.workspaceId, workspaceId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);
  if (!external) return null;

  const scopeRaw = options?.recurrenceDeleteScope?.trim();
  const scope: RecurrenceDeleteScope =
    scopeRaw === "following" || scopeRaw === "series" ? scopeRaw : "this";

  const masterId = recurringEventIdFromRaw(external.raw);
  const seriesUid = external.icalUid?.trim() || null;
  const editedStartMs = external.startAt?.getTime() ?? null;

  let targets = [external];
  if (seriesUid && (scope === "series" || scope === "following")) {
    const siblings = await db
      .select()
      .from(externalCalendarEvents)
      .where(
        and(
          eq(externalCalendarEvents.workspaceId, workspaceId),
          eq(externalCalendarEvents.icalUid, seriesUid),
          isNull(externalCalendarEvents.deletedAt),
        ),
      );
    targets =
      scope === "series"
        ? siblings
        : siblings.filter((row) => {
            if (row.id === external.id) return true;
            const startMs = row.startAt?.getTime() ?? null;
            if (
              typeof editedStartMs !== "number" ||
              !Number.isFinite(editedStartMs) ||
              typeof startMs !== "number" ||
              !Number.isFinite(startMs)
            ) {
              return true;
            }
            return startMs >= editedStartMs;
          });
  }

  let remoteDeleted = false;
  if (
    external.provider === GOOGLE_CALENDAR_PROVIDER &&
    external.calendarId?.trim()
  ) {
    const accessToken = await getGoogleCalendarAccessToken(workspaceId);
    const client = new GoogleCalendarClient(accessToken);
    const calendarId = external.calendarId;

    if (scope === "series") {
      const googleId = masterId || external.externalId?.trim() || "";
      if (googleId) {
        await client.deleteEvent({ calendarId, eventId: googleId });
        remoteDeleted = true;
      }
    } else if (scope === "following") {
      const googleMasterId = masterId || external.externalId?.trim() || "";
      if (googleMasterId && editedStartMs != null) {
        try {
          const master = await client.getEvent({
            calendarId,
            eventId: googleMasterId,
          });
          const lines = Array.isArray(master.recurrence)
            ? master.recurrence.filter(
                (line): line is string =>
                  typeof line === "string" && line.trim().length > 0,
              )
            : [];
          if (lines.length > 0) {
            const truncated = truncateRecurrenceBefore(
              lines,
              new Date(editedStartMs),
              external.allDay === true,
            );
            await client.patchEvent({
              calendarId,
              eventId: googleMasterId,
              recurrence: truncated,
              sendUpdates: "none",
            });
          }
        } catch (error) {
          // Master may already be gone; still try to drop this instance.
          if (!(error instanceof GoogleCalendarApiError && error.status === 404)) {
            throw error;
          }
        }
      }
      if (external.externalId?.trim()) {
        await client.deleteEvent({
          calendarId,
          eventId: external.externalId,
        });
        remoteDeleted = true;
      }
    } else if (external.externalId?.trim()) {
      await client.deleteEvent({
        calendarId,
        eventId: external.externalId,
      });
      remoteDeleted = true;
    }
  }

  const now = new Date();
  const targetIds = targets.map((row) => row.id);
  if (targetIds.length > 0) {
    await db
      .update(externalCalendarEvents)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(externalCalendarEvents.workspaceId, workspaceId),
          inArray(externalCalendarEvents.id, targetIds),
          isNull(externalCalendarEvents.deletedAt),
        ),
      );
  }

  const linkedMeetings = await db
    .select()
    .from(meetings)
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        inArray(meetings.externalCalendarEventId, targetIds),
        isNull(meetings.deletedAt),
      ),
    );

  const deletedMeetings: (typeof meetings.$inferSelect)[] = [];
  for (const linked of linkedMeetings) {
    const [deleted] = await db
      .update(meetings)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(meetings.workspaceId, workspaceId),
          eq(meetings.id, linked.id),
          isNull(meetings.deletedAt),
        ),
      )
      .returning();
    if (deleted) {
      await softDeleteMeetingCrmActivities(workspaceId, deleted.id);
      deletedMeetings.push(deleted);
    }
  }

  return {
    id: external.id,
    provider: external.provider,
    remoteDeleted,
    deletedMeetings,
  };
}

/** Test helper — clear in-memory OAuth state. */
export function clearGoogleCalendarOAuthPendingForTests(): void {
  oauthPendingByState.clear();
}

export function previewGoogleCalendarSecret(value: string): string {
  return previewCursorApiKey(value);
}
