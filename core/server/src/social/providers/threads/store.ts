import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";

import type {
  SocialCapabilities,
  ThreadsAccount,
  ThreadsCallbackInput,
  ThreadsSettings,
  UpdateThreadsSettingsInput,
} from "@backsteros/contracts";

import { db } from "../../../db/index.js";
import { socialAccounts, socialProviderCredentials } from "../../../db/schema.js";
import {
  exchangeThreadsCode,
  refreshThreadsToken,
  THREADS_SCOPES,
  ThreadsApiError,
  threadsAuthorizeUrl,
  threadsGraph,
} from "./client.js";

export const THREADS_APP_PROVIDER = "threads-app";
export const THREADS_PROVIDER = "threads";
const APP_KIND = "app";
const STATE_TTL_MS = 15 * 60 * 1000;
/** Renew a token when it's used and was last renewed this long ago. */
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type AccountKind = "personal" | "business";

export const THREADS_CAPABILITIES: SocialCapabilities = {
  publish: true,
  schedule: false,
  editPost: false,
  deletePost: true,
  readComments: true,
  replyComments: true,
  hideComments: false,
  deleteComments: true,
  dms: false,
  dmWebhooks: false,
  analytics: "basic",
  reviews: false,
};

export const threadsAccountRowId = (userId: string) => `threads-account:${userId}`;

type AppSession = { oauthState?: { value: string; expiresAt: number; redirectUri: string; accountKind: AccountKind } };
type AccountSession = { username: string; avatarUrl: string | null; tokenExpiresAt: string | null; refreshedAt: string };
type CredentialRow = typeof socialProviderCredentials.$inferSelect;

function where(workspaceId: string, provider: string, accountKind?: string) {
  return and(
    eq(socialProviderCredentials.workspaceId, workspaceId),
    eq(socialProviderCredentials.provider, provider),
    isNull(socialProviderCredentials.deletedAt),
    ...(accountKind ? [eq(socialProviderCredentials.accountKind, accountKind)] : []),
  );
}

async function appRow(workspaceId: string): Promise<CredentialRow | null> {
  const [row] = await db.select().from(socialProviderCredentials).where(where(workspaceId, THREADS_APP_PROVIDER, APP_KIND)).limit(1);
  return row ?? null;
}

async function accountRow(workspaceId: string, accountKind: AccountKind): Promise<CredentialRow | null> {
  const [row] = await db.select().from(socialProviderCredentials).where(where(workspaceId, THREADS_PROVIDER, accountKind)).limit(1);
  return row ?? null;
}

function preview(secret: string): string {
  return secret.length <= 8 ? "••••" : `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}

function publicAccount(row: CredentialRow | null): ThreadsAccount | null {
  if (!row) return null;
  const session = (row.session as AccountSession | null) ?? null;
  return {
    userId: row.identifier,
    username: session?.username ?? "threads",
    avatarUrl: session?.avatarUrl ?? null,
    tokenExpiresAt: session?.tokenExpiresAt ?? null,
  };
}

export async function getThreadsSettings(workspaceId: string): Promise<ThreadsSettings> {
  const row = await appRow(workspaceId);
  return {
    appConfigured: Boolean(row?.identifier && row.secret),
    appId: row?.identifier ?? null,
    appSecretPreview: row?.secret ? preview(row.secret) : null,
    accounts: {
      personal: publicAccount(await accountRow(workspaceId, "personal")),
      business: publicAccount(await accountRow(workspaceId, "business")),
    },
    scopes: [...THREADS_SCOPES],
  };
}

export async function updateThreadsSettings(workspaceId: string, patch: UpdateThreadsSettingsInput): Promise<ThreadsSettings> {
  const row = await appRow(workspaceId);
  const appId = patch.appId ?? row?.identifier ?? "";
  const appSecret = patch.appSecret ?? row?.secret ?? "";
  if (!appId || !appSecret) {
    throw new ThreadsApiError(400, "Add both the Threads App ID and the Threads App Secret", "threads_app_missing");
  }
  const changedApp = Boolean(row && row.identifier !== appId);
  await db
    .insert(socialProviderCredentials)
    .values({ workspaceId, provider: THREADS_APP_PROVIDER, accountKind: APP_KIND, identifier: appId, secret: appSecret, session: {} })
    .onConflictDoUpdate({
      target: [socialProviderCredentials.workspaceId, socialProviderCredentials.provider, socialProviderCredentials.accountKind],
      set: { identifier: appId, secret: appSecret, session: {}, deletedAt: null, updatedAt: new Date() },
    });
  // Tokens belong to the app that issued them.
  if (changedApp) {
    await disconnectThreadsKind(workspaceId, "personal");
    await disconnectThreadsKind(workspaceId, "business");
  }
  return getThreadsSettings(workspaceId);
}

async function requireApp(workspaceId: string) {
  const row = await appRow(workspaceId);
  if (!row?.identifier || !row.secret) {
    throw new ThreadsApiError(400, "Add your Threads App ID and App Secret in Settings → Threads first", "threads_app_missing");
  }
  return { appId: row.identifier, appSecret: row.secret, session: (row.session as AppSession | null) ?? {} };
}

export async function authorizeThreads(
  workspaceId: string,
  input: { redirectUri: string; accountKind: AccountKind },
): Promise<{ url: string }> {
  const { appId } = await requireApp(workspaceId);
  const state = randomBytes(24).toString("hex");
  const session: AppSession = {
    oauthState: { value: state, expiresAt: Date.now() + STATE_TTL_MS, redirectUri: input.redirectUri, accountKind: input.accountKind },
  };
  await db.update(socialProviderCredentials).set({ session, updatedAt: new Date() }).where(where(workspaceId, THREADS_APP_PROVIDER, APP_KIND));
  return { url: threadsAuthorizeUrl({ appId, redirectUri: input.redirectUri, state }) };
}

function sameState(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function completeThreadsCallback(workspaceId: string, input: ThreadsCallbackInput): Promise<ThreadsSettings> {
  const { appId, appSecret, session } = await requireApp(workspaceId);
  const pending = session.oauthState;
  if (!pending || pending.expiresAt < Date.now() || !sameState(pending.value, input.state)) {
    throw new ThreadsApiError(400, "This Threads sign-in link expired. Start Connect again.", "threads_state");
  }
  const exchanged = await exchangeThreadsCode({ appId, appSecret, code: input.code, redirectUri: pending.redirectUri });
  const me = await threadsGraph.get<{
    id: string;
    username?: string;
    name?: string;
    threads_profile_picture_url?: string;
    threads_biography?: string;
  }>("me", { fields: "id,username,name,threads_profile_picture_url,threads_biography" }, exchanged.token);
  const userId = me.id || exchanged.userId;
  const other: AccountKind = pending.accountKind === "business" ? "personal" : "business";
  if ((await accountRow(workspaceId, other))?.identifier === userId) {
    throw new ThreadsApiError(409, `@${me.username ?? "this account"} is already connected for ${other === "business" ? "Business" : "Personal"}`, "threads_in_use");
  }
  const username = me.username ?? "threads";
  const id = threadsAccountRowId(userId);
  const accountValues = {
    platform: "threads",
    handle: username,
    displayName: me.name?.trim() || username,
    url: `https://www.threads.net/@${username}`,
    avatarUrl: me.threads_profile_picture_url ?? null,
    bio: me.threads_biography ?? null,
    capabilities: THREADS_CAPABILITIES,
    disconnected: false,
    needsReconnect: false,
    updatedAt: new Date(),
  };
  await db
    .insert(socialAccounts)
    .values({ id, workspaceId, relation: "connected", provider: THREADS_PROVIDER, externalId: userId, ...accountValues })
    .onConflictDoUpdate({ target: socialAccounts.id, set: { ...accountValues, workspaceId, deletedAt: null } });
  const accountSession: AccountSession = {
    username,
    avatarUrl: me.threads_profile_picture_url ?? null,
    tokenExpiresAt: exchanged.expiresIn ? new Date(Date.now() + exchanged.expiresIn * 1000).toISOString() : null,
    refreshedAt: new Date().toISOString(),
  };
  await db
    .insert(socialProviderCredentials)
    .values({ workspaceId, provider: THREADS_PROVIDER, accountKind: pending.accountKind, identifier: userId, secret: exchanged.token, session: accountSession, socialAccountId: id })
    .onConflictDoUpdate({
      target: [socialProviderCredentials.workspaceId, socialProviderCredentials.provider, socialProviderCredentials.accountKind],
      set: { identifier: userId, secret: exchanged.token, session: accountSession, socialAccountId: id, deletedAt: null, updatedAt: new Date() },
    });
  await db.update(socialProviderCredentials).set({ session: {}, updatedAt: new Date() }).where(where(workspaceId, THREADS_APP_PROVIDER, APP_KIND));
  return getThreadsSettings(workspaceId);
}

export async function disconnectThreadsKind(workspaceId: string, accountKind: AccountKind): Promise<ThreadsSettings> {
  const row = await accountRow(workspaceId, accountKind);
  if (row) {
    await db
      .update(socialProviderCredentials)
      .set({ secret: "", session: null, socialAccountId: null, deletedAt: new Date(), updatedAt: new Date() })
      .where(where(workspaceId, THREADS_PROVIDER, accountKind));
    if (row.socialAccountId) {
      await db
        .update(socialAccounts)
        .set({ disconnected: true, deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, row.socialAccountId)));
    }
  }
  return getThreadsSettings(workspaceId);
}

/** Network → Accounts disconnect for a Threads row. */
export async function disconnectThreadsAccount(workspaceId: string, accountId: string): Promise<boolean> {
  if (!accountId.startsWith("threads-account:")) return false;
  for (const kind of ["personal", "business"] as const) {
    if ((await accountRow(workspaceId, kind))?.socialAccountId === accountId) await disconnectThreadsKind(workspaceId, kind);
  }
  return true;
}

export type ThreadsTarget = {
  accountKind: AccountKind;
  userId: string;
  token: string;
  account: { id: string; name: string; handle: string; avatarUrl: string | null; followersCount: number | null };
};

/** Token + user for a bundle (renewed on use when due), or a clear 400. */
export async function threadsTargetFor(workspaceId: string, accountKind: AccountKind): Promise<ThreadsTarget> {
  const row = await accountRow(workspaceId, accountKind);
  if (!row) {
    throw new ThreadsApiError(400, `Threads isn't connected for ${accountKind === "business" ? "Business" : "Personal"}`, "not_connected");
  }
  const session = (row.session as AccountSession | null) ?? { username: "threads", avatarUrl: null, tokenExpiresAt: null, refreshedAt: new Date(0).toISOString() };
  let token = row.secret;
  if (session.tokenExpiresAt && Date.parse(session.tokenExpiresAt) < Date.now()) {
    throw new ThreadsApiError(401, "Threads access expired. Connect again in Settings → Threads.", "threads_token_expired");
  }
  if (Date.now() - Date.parse(session.refreshedAt) > REFRESH_AFTER_MS) {
    try {
      const renewed = await refreshThreadsToken(token);
      token = renewed.token;
      const next: AccountSession = {
        ...session,
        tokenExpiresAt: renewed.expiresIn ? new Date(Date.now() + renewed.expiresIn * 1000).toISOString() : session.tokenExpiresAt,
        refreshedAt: new Date().toISOString(),
      };
      await db
        .update(socialProviderCredentials)
        .set({ secret: token, session: next, updatedAt: new Date() })
        .where(where(workspaceId, THREADS_PROVIDER, accountKind));
    } catch {
      /* keep the current token; it's still valid */
    }
  }
  const [account] = row.socialAccountId
    ? await db.select().from(socialAccounts).where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, row.socialAccountId))).limit(1)
    : [];
  return {
    accountKind,
    userId: row.identifier,
    token,
    account: {
      id: row.socialAccountId ?? row.identifier,
      name: account?.displayName ?? session.username,
      handle: account?.handle ?? session.username,
      avatarUrl: account?.avatarUrl ?? session.avatarUrl,
      followersCount: account?.followersCount ?? null,
    },
  };
}
