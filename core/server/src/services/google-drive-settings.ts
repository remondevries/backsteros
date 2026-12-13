import type {
  GoogleDriveFileSummary,
  GoogleDriveFilesResponse,
  GoogleDriveOAuthStartResult,
  GoogleDrivePickerSession,
  GoogleDriveSettings,
  GoogleDriveTestConnectionResult,
  UpdateGoogleDriveSettingsInput,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import { workspaceIntegrationSecrets } from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import {
  buildGoogleDriveAuthorizeUrl,
  exchangeGoogleAuthorizationCode,
  GoogleDriveApiError,
  GoogleDriveClient,
  refreshGoogleAccessToken,
} from "../lib/google-drive-client.js";
import { eq } from "drizzle-orm";

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const ACCESS_TOKEN_SKEW_MS = 60_000;

type OAuthPending = {
  workspaceId: string;
  redirectUri: string;
  expiresAt: number;
};

const oauthPendingByState = new Map<string, OAuthPending>();

type SecretRow = {
  googleDriveClientId: string | null;
  googleDriveClientSecret: string | null;
  googleDriveRefreshToken: string | null;
  googleDriveAccessToken: string | null;
  googleDriveAccessTokenExpiresAt: Date | null;
  googleDriveAccountEmail: string | null;
};

function pruneOAuthPending(): void {
  const now = Date.now();
  for (const [state, entry] of oauthPendingByState) {
    if (entry.expiresAt <= now) oauthPendingByState.delete(state);
  }
}

export function resolveGoogleDriveOAuthRedirectUri(
  requestOrigin?: string | null,
): string {
  const fromEnv =
    process.env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI?.trim() ||
    process.env.GOOGLE_CALENDAR_OAUTH_REDIRECT_URI?.trim() ||
    process.env.PUBLIC_API_URL?.trim() ||
    process.env.BACKSTEROS_PUBLIC_API_URL?.trim() ||
    "";
  const base = (fromEnv || requestOrigin?.trim() || "http://127.0.0.1:8788").replace(
    /\/$/,
    "",
  );
  if (base.includes("/api/v1/settings/google-drive/oauth/callback")) {
    return base;
  }
  // If env pointed at calendar callback base URL only, still append drive path.
  const origin = base.replace(
    /\/api\/v1\/settings\/google-calendar\/oauth\/callback$/,
    "",
  );
  return `${origin}/api/v1/settings/google-drive/oauth/callback`;
}

function envClientId(): string | null {
  return (
    process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() ||
    process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() ||
    null
  );
}

function envClientSecret(): string | null {
  return (
    process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim() ||
    process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() ||
    null
  );
}

async function getSecretRow(workspaceId: string): Promise<SecretRow | null> {
  const [row] = await db
    .select({
      googleDriveClientId: workspaceIntegrationSecrets.googleDriveClientId,
      googleDriveClientSecret:
        workspaceIntegrationSecrets.googleDriveClientSecret,
      googleDriveRefreshToken:
        workspaceIntegrationSecrets.googleDriveRefreshToken,
      googleDriveAccessToken: workspaceIntegrationSecrets.googleDriveAccessToken,
      googleDriveAccessTokenExpiresAt:
        workspaceIntegrationSecrets.googleDriveAccessTokenExpiresAt,
      googleDriveAccountEmail:
        workspaceIntegrationSecrets.googleDriveAccountEmail,
    })
    .from(workspaceIntegrationSecrets)
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId))
    .limit(1);
  return row ?? null;
}

function resolveClientId(row: SecretRow | null): string | null {
  return row?.googleDriveClientId?.trim() || envClientId();
}

function resolveClientSecret(row: SecretRow | null): string | null {
  return row?.googleDriveClientSecret?.trim() || envClientSecret();
}

function toFileSummary(file: {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
  iconLink?: string;
  thumbnailLink?: string;
}): GoogleDriveFileSummary {
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    modifiedTime: file.modifiedTime?.trim() || null,
    size: (() => {
      if (typeof file.size !== "string" || !file.size.trim()) return null;
      const parsed = Number.parseInt(file.size, 10);
      return Number.isFinite(parsed) ? parsed : null;
    })(),
    webViewLink:
      file.webViewLink?.trim() ||
      `https://drive.google.com/file/d/${file.id}/view`,
    iconLink: file.iconLink?.trim() || null,
    thumbnailLink: file.thumbnailLink?.trim() || null,
  };
}

export async function getGoogleDriveSettings(
  workspaceId: string,
  requestOrigin?: string | null,
): Promise<GoogleDriveSettings> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  const refreshToken = row?.googleDriveRefreshToken?.trim() || null;
  return {
    clientIdConfigured: Boolean(clientId),
    clientSecretConfigured: Boolean(clientSecret),
    refreshTokenConfigured: Boolean(refreshToken),
    connected: Boolean(clientId && clientSecret && refreshToken),
    accountEmail: row?.googleDriveAccountEmail?.trim() || null,
    oauthRedirectUri: resolveGoogleDriveOAuthRedirectUri(requestOrigin),
  };
}

export async function updateGoogleDriveSettings(
  workspaceId: string,
  patch: UpdateGoogleDriveSettingsInput,
  requestOrigin?: string | null,
): Promise<GoogleDriveSettings> {
  const current = await getSecretRow(workspaceId);
  let nextClientId = current?.googleDriveClientId ?? null;
  let nextClientSecret = current?.googleDriveClientSecret ?? null;
  let nextRefresh = current?.googleDriveRefreshToken ?? null;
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
      googleDriveClientId: nextClientId,
      googleDriveClientSecret: nextClientSecret,
      googleDriveRefreshToken: nextRefresh,
      googleDriveAccessToken: clearTokens
        ? null
        : (current?.googleDriveAccessToken ?? null),
      googleDriveAccessTokenExpiresAt: clearTokens
        ? null
        : (current?.googleDriveAccessTokenExpiresAt ?? null),
      googleDriveAccountEmail: clearTokens
        ? null
        : (current?.googleDriveAccountEmail ?? null),
    })
    .onConflictDoUpdate({
      target: workspaceIntegrationSecrets.workspaceId,
      set: {
        googleDriveClientId: nextClientId,
        googleDriveClientSecret: nextClientSecret,
        googleDriveRefreshToken: nextRefresh,
        ...(clearTokens
          ? {
              googleDriveAccessToken: null,
              googleDriveAccessTokenExpiresAt: null,
              googleDriveAccountEmail:
                patch.refreshToken !== undefined && nextRefresh
                  ? (current?.googleDriveAccountEmail ?? null)
                  : null,
            }
          : {}),
        updatedAt: new Date(),
      },
    });

  return getGoogleDriveSettings(workspaceId, requestOrigin);
}

export async function startGoogleDriveOAuth(
  workspaceId: string,
  requestOrigin?: string | null,
): Promise<GoogleDriveOAuthStartResult> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  if (!clientId || !clientSecret) {
    throw new Error(
      "Google Drive OAuth client id and secret are required. Paste them in Settings or set GOOGLE_DRIVE_CLIENT_ID / GOOGLE_DRIVE_CLIENT_SECRET (or reuse GOOGLE_CALENDAR_*).",
    );
  }
  pruneOAuthPending();
  const redirectUri = resolveGoogleDriveOAuthRedirectUri(requestOrigin);
  const state = newId();
  oauthPendingByState.set(state, {
    workspaceId,
    redirectUri,
    expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
  });
  return {
    authorizeUrl: buildGoogleDriveAuthorizeUrl({
      clientId,
      redirectUri,
      state,
    }),
    redirectUri,
  };
}

export async function completeGoogleDriveOAuth(input: {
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
    if (!tokens.refresh_token && !row?.googleDriveRefreshToken) {
      return {
        ok: false,
        message:
          "Google did not return a refresh token. Revoke BacksterOS access in Google Account → Security → Third-party access, then Connect again.",
      };
    }
    const refreshToken =
      tokens.refresh_token?.trim() ||
      row?.googleDriveRefreshToken?.trim() ||
      null;
    const expiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000)
      : null;
    const client = new GoogleDriveClient(tokens.access_token);
    const accountEmail = await client.getAccountEmail();

    await db
      .insert(workspaceIntegrationSecrets)
      .values({
        workspaceId: pending.workspaceId,
        googleDriveRefreshToken: refreshToken,
        googleDriveAccessToken: tokens.access_token,
        googleDriveAccessTokenExpiresAt: expiresAt,
        googleDriveAccountEmail: accountEmail,
      })
      .onConflictDoUpdate({
        target: workspaceIntegrationSecrets.workspaceId,
        set: {
          googleDriveRefreshToken: refreshToken,
          googleDriveAccessToken: tokens.access_token,
          googleDriveAccessTokenExpiresAt: expiresAt,
          googleDriveAccountEmail: accountEmail,
          updatedAt: new Date(),
        },
      });

    return {
      ok: true,
      message: accountEmail
        ? `Connected as ${accountEmail}. You can close this window.`
        : "Google Drive connected. You can close this window.",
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
      googleDriveAccessToken: accessToken,
      googleDriveAccessTokenExpiresAt: expiresAt,
      ...(accountEmail !== undefined
        ? { googleDriveAccountEmail: accountEmail }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId));
}

export async function getGoogleDriveAccessToken(
  workspaceId: string,
): Promise<string> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  const clientSecret = resolveClientSecret(row);
  const refreshToken = row?.googleDriveRefreshToken?.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Google Drive is not connected.");
  }

  const existing = row?.googleDriveAccessToken?.trim();
  const expiresAt = row?.googleDriveAccessTokenExpiresAt;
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

export function googleCloudAppIdFromClientId(
  clientId: string,
): string | null {
  const prefix = clientId.split("-")[0]?.trim() ?? "";
  return /^\d+$/.test(prefix) ? prefix : null;
}

export async function getGoogleDrivePickerSession(
  workspaceId: string,
): Promise<GoogleDrivePickerSession> {
  const row = await getSecretRow(workspaceId);
  const clientId = resolveClientId(row);
  if (!clientId) {
    throw new Error("Google Drive is not connected.");
  }
  const appId = googleCloudAppIdFromClientId(clientId);
  if (!appId) {
    throw new Error("Google Drive client id is missing a Cloud project number.");
  }
  const accessToken = await getGoogleDriveAccessToken(workspaceId);
  return {
    clientId,
    appId,
    accessToken,
    accountEmail: row?.googleDriveAccountEmail?.trim() || null,
  };
}

export async function testGoogleDriveConnection(
  workspaceId: string,
): Promise<GoogleDriveTestConnectionResult> {
  try {
    const accessToken = await getGoogleDriveAccessToken(workspaceId);
    const client = new GoogleDriveClient(accessToken);
    const [listed, accountEmail] = await Promise.all([
      client.listFiles({ pageSize: 1 }),
      client.getAccountEmail(),
    ]);
    if (accountEmail) {
      await persistAccessToken(
        workspaceId,
        accessToken,
        (await getSecretRow(workspaceId))?.googleDriveAccessTokenExpiresAt ??
          null,
        accountEmail,
      );
    }
    return {
      ok: true,
      error: null,
      accountEmail,
      fileCount: listed.files.length,
    };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof GoogleDriveApiError || error instanceof Error
          ? error.message
          : "Google Drive connection test failed.",
      accountEmail: null,
      fileCount: null,
    };
  }
}

const LIST_CACHE_TTL_MS = 45_000;
const listCache = new Map<
  string,
  { expiresAt: number; value: GoogleDriveFilesResponse }
>();

function listCacheKey(
  workspaceId: string,
  input?: { q?: string; pageToken?: string },
): string {
  return `${workspaceId}\0${input?.q?.trim() ?? ""}\0${input?.pageToken?.trim() ?? ""}`;
}

export async function listGoogleDriveFiles(
  workspaceId: string,
  input?: { q?: string; pageToken?: string },
): Promise<GoogleDriveFilesResponse> {
  const key = listCacheKey(workspaceId, input);
  const cached = listCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const accessToken = await getGoogleDriveAccessToken(workspaceId);
  const client = new GoogleDriveClient(accessToken);
  const listed = await client.listFiles({
    q: input?.q,
    pageToken: input?.pageToken,
  });
  const value: GoogleDriveFilesResponse = {
    files: listed.files.map(toFileSummary),
    nextPageToken: listed.nextPageToken,
  };
  listCache.set(key, { expiresAt: Date.now() + LIST_CACHE_TTL_MS, value });
  return value;
}

export async function getGoogleDriveFile(
  workspaceId: string,
  fileId: string,
): Promise<GoogleDriveFileSummary> {
  const accessToken = await getGoogleDriveAccessToken(workspaceId);
  const client = new GoogleDriveClient(accessToken);
  return toFileSummary(await client.getFile(fileId));
}

export async function streamGoogleDriveFileContent(
  workspaceId: string,
  fileId: string,
  input?: { range?: string | null },
): Promise<Response> {
  const accessToken = await getGoogleDriveAccessToken(workspaceId);
  const client = new GoogleDriveClient(accessToken);
  return client.getFileContent(fileId, { range: input?.range });
}

/** Fetch Drive's generated thumbnail via the signed thumbnailLink. */
export async function streamGoogleDriveThumbnail(
  workspaceId: string,
  fileId: string,
): Promise<Response> {
  const accessToken = await getGoogleDriveAccessToken(workspaceId);
  const client = new GoogleDriveClient(accessToken);
  const file = await client.getFile(fileId);
  const raw = file.thumbnailLink?.trim();
  if (!raw) {
    throw new GoogleDriveApiError("No thumbnail for this Drive file", 404, "");
  }
  // Prefer a larger still when Drive hands back a tiny preview size.
  const thumbnailUrl = raw.replace(/=s\d+([^\d]|$)/, "=s1280$1");
  const response = await fetch(thumbnailUrl, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    // Signed googleusercontent URLs often work without the Bearer header.
    const retry = await fetch(thumbnailUrl);
    if (!retry.ok) {
      throw new GoogleDriveApiError(
        `Could not load Drive thumbnail (${retry.status})`,
        retry.status,
        "",
      );
    }
    return retry;
  }
  return response;
}

export { GoogleDriveApiError };
