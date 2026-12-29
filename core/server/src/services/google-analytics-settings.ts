import type {
  GoogleAnalyticsOAuthStartResult,
  GoogleAnalyticsSettings,
  GoogleAnalyticsTestConnectionResult,
  UpdateGoogleAnalyticsSettingsInput,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import { workspaceIntegrationSecrets } from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import {
  buildGoogleAnalyticsAuthorizeUrl,
  exchangeGoogleAuthorizationCode,
  GoogleAnalyticsApiError,
  GoogleAnalyticsClient,
  refreshGoogleAccessToken,
  resolveGoogleAnalyticsOAuthRedirectUri,
} from "../lib/google-analytics-client.js";
import { eq } from "drizzle-orm";

export { resolveGoogleAnalyticsOAuthRedirectUri };

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const ACCESS_TOKEN_SKEW_MS = 60_000;

type OAuthPending = {
  workspaceId: string;
  redirectUri: string;
  expiresAt: number;
};

const oauthPendingByState = new Map<string, OAuthPending>();

type SecretRow = {
  googleAnalyticsClientId: string | null;
  googleAnalyticsClientSecret: string | null;
  googleAnalyticsRefreshToken: string | null;
  googleAnalyticsAccessToken: string | null;
  googleAnalyticsAccessTokenExpiresAt: Date | null;
  googleAnalyticsAccountEmail: string | null;
  googleSearchConsoleClientId: string | null;
  googleSearchConsoleClientSecret: string | null;
  googleDriveClientId: string | null;
  googleDriveClientSecret: string | null;
  googleCalendarClientId: string | null;
  googleCalendarClientSecret: string | null;
};

function pruneOAuthPending(): void {
  const now = Date.now();
  for (const [state, entry] of oauthPendingByState) {
    if (entry.expiresAt <= now) oauthPendingByState.delete(state);
  }
}

function envClientId(): string | null {
  return (
    process.env.GOOGLE_ANALYTICS_CLIENT_ID?.trim() ||
    process.env.GOOGLE_SEARCH_CONSOLE_CLIENT_ID?.trim() ||
    process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() ||
    process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() ||
    null
  );
}

function envClientSecret(): string | null {
  return (
    process.env.GOOGLE_ANALYTICS_CLIENT_SECRET?.trim() ||
    process.env.GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET?.trim() ||
    process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim() ||
    process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() ||
    null
  );
}

async function getSecretRow(workspaceId: string): Promise<SecretRow | null> {
  const [row] = await db
    .select({
      googleAnalyticsClientId:
        workspaceIntegrationSecrets.googleAnalyticsClientId,
      googleAnalyticsClientSecret:
        workspaceIntegrationSecrets.googleAnalyticsClientSecret,
      googleAnalyticsRefreshToken:
        workspaceIntegrationSecrets.googleAnalyticsRefreshToken,
      googleAnalyticsAccessToken:
        workspaceIntegrationSecrets.googleAnalyticsAccessToken,
      googleAnalyticsAccessTokenExpiresAt:
        workspaceIntegrationSecrets.googleAnalyticsAccessTokenExpiresAt,
      googleAnalyticsAccountEmail:
        workspaceIntegrationSecrets.googleAnalyticsAccountEmail,
      googleSearchConsoleClientId:
        workspaceIntegrationSecrets.googleSearchConsoleClientId,
      googleSearchConsoleClientSecret:
        workspaceIntegrationSecrets.googleSearchConsoleClientSecret,
      googleDriveClientId: workspaceIntegrationSecrets.googleDriveClientId,
      googleDriveClientSecret:
        workspaceIntegrationSecrets.googleDriveClientSecret,
      googleCalendarClientId: workspaceIntegrationSecrets.googleCalendarClientId,
      googleCalendarClientSecret:
        workspaceIntegrationSecrets.googleCalendarClientSecret,
    })
    .from(workspaceIntegrationSecrets)
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId))
    .limit(1);
  return row ?? null;
}

function resolveClientId(row: SecretRow | null): string | null {
  return (
    row?.googleAnalyticsClientId?.trim() ||
    row?.googleSearchConsoleClientId?.trim() ||
    row?.googleDriveClientId?.trim() ||
    row?.googleCalendarClientId?.trim() ||
    envClientId()
  );
}

function resolveClientSecret(row: SecretRow | null): string | null {
  return (
    row?.googleAnalyticsClientSecret?.trim() ||
    row?.googleSearchConsoleClientSecret?.trim() ||
    row?.googleDriveClientSecret?.trim() ||
    row?.googleCalendarClientSecret?.trim() ||
    envClientSecret()
  );
}

export async function getGoogleAnalyticsSettings(
  workspaceId: string,
  requestOrigin?: string | null,
): Promise<GoogleAnalyticsSettings> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  const refreshToken = row?.googleAnalyticsRefreshToken?.trim() || null;
  return {
    clientIdConfigured: Boolean(clientId),
    clientSecretConfigured: Boolean(clientSecret),
    refreshTokenConfigured: Boolean(refreshToken),
    connected: Boolean(clientId && clientSecret && refreshToken),
    accountEmail: row?.googleAnalyticsAccountEmail?.trim() || null,
    oauthRedirectUri: resolveGoogleAnalyticsOAuthRedirectUri(requestOrigin),
  };
}

export async function updateGoogleAnalyticsSettings(
  workspaceId: string,
  patch: UpdateGoogleAnalyticsSettingsInput,
  requestOrigin?: string | null,
): Promise<GoogleAnalyticsSettings> {
  const current = await getSecretRow(workspaceId);
  let nextClientId = current?.googleAnalyticsClientId ?? null;
  let nextClientSecret = current?.googleAnalyticsClientSecret ?? null;
  let nextRefresh = current?.googleAnalyticsRefreshToken ?? null;
  let clearTokens = false;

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

  await db
    .insert(workspaceIntegrationSecrets)
    .values({
      workspaceId,
      googleAnalyticsClientId: nextClientId,
      googleAnalyticsClientSecret: nextClientSecret,
      googleAnalyticsRefreshToken: nextRefresh,
      googleAnalyticsAccessToken: clearTokens
        ? null
        : (current?.googleAnalyticsAccessToken ?? null),
      googleAnalyticsAccessTokenExpiresAt: clearTokens
        ? null
        : (current?.googleAnalyticsAccessTokenExpiresAt ?? null),
      googleAnalyticsAccountEmail: clearTokens
        ? null
        : (current?.googleAnalyticsAccountEmail ?? null),
    })
    .onConflictDoUpdate({
      target: workspaceIntegrationSecrets.workspaceId,
      set: {
        googleAnalyticsClientId: nextClientId,
        googleAnalyticsClientSecret: nextClientSecret,
        googleAnalyticsRefreshToken: nextRefresh,
        ...(clearTokens
          ? {
              googleAnalyticsAccessToken: null,
              googleAnalyticsAccessTokenExpiresAt: null,
              googleAnalyticsAccountEmail:
                patch.refreshToken !== undefined && nextRefresh
                  ? (current?.googleAnalyticsAccountEmail ?? null)
                  : null,
            }
          : {}),
        updatedAt: new Date(),
      },
    });

  return getGoogleAnalyticsSettings(workspaceId, requestOrigin);
}

export async function startGoogleAnalyticsOAuth(
  workspaceId: string,
  requestOrigin?: string | null,
): Promise<GoogleAnalyticsOAuthStartResult> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  if (!clientId || !clientSecret) {
    throw new Error(
      "Google Analytics OAuth client id and secret are required. Paste them in Settings, reuse the Search Console, Calendar, or Drive client, or set GOOGLE_ANALYTICS_CLIENT_ID / GOOGLE_ANALYTICS_CLIENT_SECRET.",
    );
  }
  pruneOAuthPending();
  const redirectUri = resolveGoogleAnalyticsOAuthRedirectUri(requestOrigin);
  const state = newId();
  oauthPendingByState.set(state, {
    workspaceId,
    redirectUri,
    expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
  });
  return {
    authorizeUrl: buildGoogleAnalyticsAuthorizeUrl({
      clientId,
      redirectUri,
      state,
    }),
    redirectUri,
  };
}

export async function completeGoogleAnalyticsOAuth(input: {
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
    if (!tokens.refresh_token && !row?.googleAnalyticsRefreshToken) {
      return {
        ok: false,
        message:
          "Google did not return a refresh token. Revoke BacksterOS access in Google Account → Security → Third-party access, then Connect again.",
      };
    }
    const refreshToken =
      tokens.refresh_token?.trim() ||
      row?.googleAnalyticsRefreshToken?.trim() ||
      null;
    const expiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000)
      : null;
    const client = new GoogleAnalyticsClient(tokens.access_token);
    const accountEmail = await client.getAccountEmail();

    await db
      .insert(workspaceIntegrationSecrets)
      .values({
        workspaceId: pending.workspaceId,
        googleAnalyticsRefreshToken: refreshToken,
        googleAnalyticsAccessToken: tokens.access_token,
        googleAnalyticsAccessTokenExpiresAt: expiresAt,
        googleAnalyticsAccountEmail: accountEmail,
      })
      .onConflictDoUpdate({
        target: workspaceIntegrationSecrets.workspaceId,
        set: {
          googleAnalyticsRefreshToken: refreshToken,
          googleAnalyticsAccessToken: tokens.access_token,
          googleAnalyticsAccessTokenExpiresAt: expiresAt,
          googleAnalyticsAccountEmail: accountEmail,
          updatedAt: new Date(),
        },
      });

    return {
      ok: true,
      message: accountEmail
        ? `Connected as ${accountEmail}. You can close this window.`
        : "Google Analytics connected. You can close this window.",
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
      googleAnalyticsAccessToken: accessToken,
      googleAnalyticsAccessTokenExpiresAt: expiresAt,
      ...(accountEmail !== undefined
        ? { googleAnalyticsAccountEmail: accountEmail }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId));
}

export async function getGoogleAnalyticsAccessToken(
  workspaceId: string,
): Promise<string> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  const refreshToken = row?.googleAnalyticsRefreshToken?.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Google Analytics is not connected.");
  }

  const existing = row?.googleAnalyticsAccessToken?.trim();
  const expiresAt = row?.googleAnalyticsAccessTokenExpiresAt;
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

export async function testGoogleAnalyticsConnection(
  workspaceId: string,
): Promise<GoogleAnalyticsTestConnectionResult> {
  try {
    const accessToken = await getGoogleAnalyticsAccessToken(workspaceId);
    const client = new GoogleAnalyticsClient(accessToken);
    const [properties, accountEmail] = await Promise.all([
      client.listProperties(),
      client.getAccountEmail(),
    ]);
    const firstProperty = properties[0]?.property;
    if (firstProperty) {
      await client.checkReportAccess(firstProperty);
    }
    if (accountEmail) {
      await persistAccessToken(
        workspaceId,
        accessToken,
        (await getSecretRow(workspaceId))
          ?.googleAnalyticsAccessTokenExpiresAt ?? null,
        accountEmail,
      );
    }
    return {
      ok: true,
      error: null,
      accountEmail,
      propertyCount: properties.length,
      properties,
    };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof GoogleAnalyticsApiError || error instanceof Error
          ? error.message
          : "Google Analytics connection test failed.",
      accountEmail: null,
      propertyCount: null,
      properties: null,
    };
  }
}

export { GoogleAnalyticsApiError };
