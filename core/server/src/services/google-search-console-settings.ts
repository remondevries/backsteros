import type {
  GoogleSearchConsoleOAuthStartResult,
  GoogleSearchConsoleSettings,
  GoogleSearchConsoleTestConnectionResult,
  UpdateGoogleSearchConsoleSettingsInput,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import { workspaceIntegrationSecrets } from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import {
  buildGoogleSearchConsoleAuthorizeUrl,
  exchangeGoogleAuthorizationCode,
  GoogleSearchConsoleApiError,
  GoogleSearchConsoleClient,
  refreshGoogleAccessToken,
  resolveGoogleSearchConsoleOAuthRedirectUri,
} from "../lib/google-search-console-client.js";
import { eq } from "drizzle-orm";

export { resolveGoogleSearchConsoleOAuthRedirectUri };

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const ACCESS_TOKEN_SKEW_MS = 60_000;

type OAuthPending = {
  workspaceId: string;
  redirectUri: string;
  expiresAt: number;
};

const oauthPendingByState = new Map<string, OAuthPending>();

type SecretRow = {
  googleSearchConsoleClientId: string | null;
  googleSearchConsoleClientSecret: string | null;
  googleSearchConsoleRefreshToken: string | null;
  googleSearchConsoleAccessToken: string | null;
  googleSearchConsoleAccessTokenExpiresAt: Date | null;
  googleSearchConsoleAccountEmail: string | null;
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
    process.env.GOOGLE_SEARCH_CONSOLE_CLIENT_ID?.trim() ||
    process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() ||
    process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() ||
    null
  );
}

function envClientSecret(): string | null {
  return (
    process.env.GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET?.trim() ||
    process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim() ||
    process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() ||
    null
  );
}

async function getSecretRow(workspaceId: string): Promise<SecretRow | null> {
  const [row] = await db
    .select({
      googleSearchConsoleClientId:
        workspaceIntegrationSecrets.googleSearchConsoleClientId,
      googleSearchConsoleClientSecret:
        workspaceIntegrationSecrets.googleSearchConsoleClientSecret,
      googleSearchConsoleRefreshToken:
        workspaceIntegrationSecrets.googleSearchConsoleRefreshToken,
      googleSearchConsoleAccessToken:
        workspaceIntegrationSecrets.googleSearchConsoleAccessToken,
      googleSearchConsoleAccessTokenExpiresAt:
        workspaceIntegrationSecrets.googleSearchConsoleAccessTokenExpiresAt,
      googleSearchConsoleAccountEmail:
        workspaceIntegrationSecrets.googleSearchConsoleAccountEmail,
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
    row?.googleSearchConsoleClientId?.trim() ||
    row?.googleDriveClientId?.trim() ||
    row?.googleCalendarClientId?.trim() ||
    envClientId()
  );
}

function resolveClientSecret(row: SecretRow | null): string | null {
  return (
    row?.googleSearchConsoleClientSecret?.trim() ||
    row?.googleDriveClientSecret?.trim() ||
    row?.googleCalendarClientSecret?.trim() ||
    envClientSecret()
  );
}

export async function getGoogleSearchConsoleSettings(
  workspaceId: string,
  requestOrigin?: string | null,
): Promise<GoogleSearchConsoleSettings> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  const refreshToken = row?.googleSearchConsoleRefreshToken?.trim() || null;
  return {
    clientIdConfigured: Boolean(clientId),
    clientSecretConfigured: Boolean(clientSecret),
    refreshTokenConfigured: Boolean(refreshToken),
    connected: Boolean(clientId && clientSecret && refreshToken),
    accountEmail: row?.googleSearchConsoleAccountEmail?.trim() || null,
    oauthRedirectUri: resolveGoogleSearchConsoleOAuthRedirectUri(requestOrigin),
  };
}

export async function updateGoogleSearchConsoleSettings(
  workspaceId: string,
  patch: UpdateGoogleSearchConsoleSettingsInput,
  requestOrigin?: string | null,
): Promise<GoogleSearchConsoleSettings> {
  const current = await getSecretRow(workspaceId);
  let nextClientId = current?.googleSearchConsoleClientId ?? null;
  let nextClientSecret = current?.googleSearchConsoleClientSecret ?? null;
  let nextRefresh = current?.googleSearchConsoleRefreshToken ?? null;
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
      googleSearchConsoleClientId: nextClientId,
      googleSearchConsoleClientSecret: nextClientSecret,
      googleSearchConsoleRefreshToken: nextRefresh,
      googleSearchConsoleAccessToken: clearTokens
        ? null
        : (current?.googleSearchConsoleAccessToken ?? null),
      googleSearchConsoleAccessTokenExpiresAt: clearTokens
        ? null
        : (current?.googleSearchConsoleAccessTokenExpiresAt ?? null),
      googleSearchConsoleAccountEmail: clearTokens
        ? null
        : (current?.googleSearchConsoleAccountEmail ?? null),
    })
    .onConflictDoUpdate({
      target: workspaceIntegrationSecrets.workspaceId,
      set: {
        googleSearchConsoleClientId: nextClientId,
        googleSearchConsoleClientSecret: nextClientSecret,
        googleSearchConsoleRefreshToken: nextRefresh,
        ...(clearTokens
          ? {
              googleSearchConsoleAccessToken: null,
              googleSearchConsoleAccessTokenExpiresAt: null,
              googleSearchConsoleAccountEmail:
                patch.refreshToken !== undefined && nextRefresh
                  ? (current?.googleSearchConsoleAccountEmail ?? null)
                  : null,
            }
          : {}),
        updatedAt: new Date(),
      },
    });

  return getGoogleSearchConsoleSettings(workspaceId, requestOrigin);
}

export async function startGoogleSearchConsoleOAuth(
  workspaceId: string,
  requestOrigin?: string | null,
): Promise<GoogleSearchConsoleOAuthStartResult> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  if (!clientId || !clientSecret) {
    throw new Error(
      "Google Search Console OAuth client id and secret are required. Paste them in Settings, reuse the Calendar or Drive client, or set GOOGLE_SEARCH_CONSOLE_CLIENT_ID / GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET.",
    );
  }
  pruneOAuthPending();
  const redirectUri = resolveGoogleSearchConsoleOAuthRedirectUri(requestOrigin);
  const state = newId();
  oauthPendingByState.set(state, {
    workspaceId,
    redirectUri,
    expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
  });
  return {
    authorizeUrl: buildGoogleSearchConsoleAuthorizeUrl({
      clientId,
      redirectUri,
      state,
    }),
    redirectUri,
  };
}

export async function completeGoogleSearchConsoleOAuth(input: {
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
    if (!tokens.refresh_token && !row?.googleSearchConsoleRefreshToken) {
      return {
        ok: false,
        message:
          "Google did not return a refresh token. Revoke BacksterOS access in Google Account → Security → Third-party access, then Connect again.",
      };
    }
    const refreshToken =
      tokens.refresh_token?.trim() ||
      row?.googleSearchConsoleRefreshToken?.trim() ||
      null;
    const expiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000)
      : null;
    const client = new GoogleSearchConsoleClient(tokens.access_token);
    const accountEmail = await client.getAccountEmail();

    await db
      .insert(workspaceIntegrationSecrets)
      .values({
        workspaceId: pending.workspaceId,
        googleSearchConsoleRefreshToken: refreshToken,
        googleSearchConsoleAccessToken: tokens.access_token,
        googleSearchConsoleAccessTokenExpiresAt: expiresAt,
        googleSearchConsoleAccountEmail: accountEmail,
      })
      .onConflictDoUpdate({
        target: workspaceIntegrationSecrets.workspaceId,
        set: {
          googleSearchConsoleRefreshToken: refreshToken,
          googleSearchConsoleAccessToken: tokens.access_token,
          googleSearchConsoleAccessTokenExpiresAt: expiresAt,
          googleSearchConsoleAccountEmail: accountEmail,
          updatedAt: new Date(),
        },
      });

    return {
      ok: true,
      message: accountEmail
        ? `Connected as ${accountEmail}. You can close this window.`
        : "Google Search Console connected. You can close this window.",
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
      googleSearchConsoleAccessToken: accessToken,
      googleSearchConsoleAccessTokenExpiresAt: expiresAt,
      ...(accountEmail !== undefined
        ? { googleSearchConsoleAccountEmail: accountEmail }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId));
}

export async function getGoogleSearchConsoleAccessToken(
  workspaceId: string,
): Promise<string> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  const refreshToken = row?.googleSearchConsoleRefreshToken?.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Google Search Console is not connected.");
  }

  const existing = row?.googleSearchConsoleAccessToken?.trim();
  const expiresAt = row?.googleSearchConsoleAccessTokenExpiresAt;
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

export async function testGoogleSearchConsoleConnection(
  workspaceId: string,
): Promise<GoogleSearchConsoleTestConnectionResult> {
  try {
    const accessToken = await getGoogleSearchConsoleAccessToken(workspaceId);
    const client = new GoogleSearchConsoleClient(accessToken);
    const [sites, accountEmail] = await Promise.all([
      client.listSites(),
      client.getAccountEmail(),
    ]);
    if (accountEmail) {
      await persistAccessToken(
        workspaceId,
        accessToken,
        (await getSecretRow(workspaceId))
          ?.googleSearchConsoleAccessTokenExpiresAt ?? null,
        accountEmail,
      );
    }
    return {
      ok: true,
      error: null,
      accountEmail,
      siteCount: sites.length,
      sites,
    };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof GoogleSearchConsoleApiError || error instanceof Error
          ? error.message
          : "Google Search Console connection test failed.",
      accountEmail: null,
      siteCount: null,
      sites: null,
    };
  }
}

export { GoogleSearchConsoleApiError };
