import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type {
  MetaAssignInput,
  MetaCallbackInput,
  MetaPage,
  MetaSettings,
  SocialCapabilities,
  UpdateMetaSettingsInput,
} from "@backsteros/contracts";

import { db } from "../../../db/index.js";
import { socialAccounts, socialProviderCredentials } from "../../../db/schema.js";
import { META_GRAPH_VERSION, MetaApiError, metaDialogUrl, metaGraph, type MetaAuth } from "./client.js";
import { metaWebhookUrl, metaWebhookVerifyToken } from "./webhook.js";

export const META_APP_PROVIDER = "meta";
export const FACEBOOK_PROVIDER = "facebook";
export const INSTAGRAM_PROVIDER = "instagram";
/** The app row isn't a bundle; it holds the app + the signed-in Meta user. */
const APP_KIND = "app";
const STATE_TTL_MS = 15 * 60 * 1000;

export type AccountKind = "personal" | "business";
export type MetaPlatform = "facebook" | "instagram";

const BASE_CAPABILITIES: SocialCapabilities = {
  publish: true,
  schedule: false,
  editPost: true,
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
export const FACEBOOK_CAPABILITIES: SocialCapabilities = BASE_CAPABILITIES;
/** Instagram has no caption edit through the API. */
export const INSTAGRAM_CAPABILITIES: SocialCapabilities = { ...BASE_CAPABILITIES, editPost: false };

export const facebookAccountRowId = (pageId: string) => `facebook-page:${pageId}`;
export const instagramAccountRowId = (igId: string) => `instagram-account:${igId}`;

type StoredPage = MetaPage & { accessToken: string; link: string | null };

type AppSession = {
  configId?: string | null;
  userToken?: string;
  userTokenExpiresAt?: string | null;
  userId?: string;
  userName?: string;
  pages?: StoredPage[];
  oauthState?: { value: string; expiresAt: number; redirectUri: string };
};

type CredentialRow = typeof socialProviderCredentials.$inferSelect;

function credentialWhere(workspaceId: string, provider: string, accountKind?: string) {
  return and(
    eq(socialProviderCredentials.workspaceId, workspaceId),
    eq(socialProviderCredentials.provider, provider),
    isNull(socialProviderCredentials.deletedAt),
    ...(accountKind ? [eq(socialProviderCredentials.accountKind, accountKind)] : []),
  );
}

/** Soft delete (replicates to the peer core) and drop the token right away. */
async function softDeleteCredential(workspaceId: string, provider: string, accountKind: string) {
  await db
    .update(socialProviderCredentials)
    .set({ secret: "", session: null, socialAccountId: null, deletedAt: new Date(), updatedAt: new Date() })
    .where(credentialWhere(workspaceId, provider, accountKind));
}

async function appRow(workspaceId: string): Promise<CredentialRow | null> {
  const [row] = await db
    .select()
    .from(socialProviderCredentials)
    .where(credentialWhere(workspaceId, META_APP_PROVIDER, APP_KIND))
    .limit(1);
  return row ?? null;
}

function appSession(row: CredentialRow | null): AppSession {
  return (row?.session as AppSession | null) ?? {};
}

async function saveAppSession(workspaceId: string, session: AppSession) {
  await db
    .update(socialProviderCredentials)
    .set({ session, updatedAt: new Date() })
    .where(credentialWhere(workspaceId, META_APP_PROVIDER, APP_KIND));
}

function previewSecret(secret: string): string {
  return secret.length <= 8 ? "••••" : `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}

async function pageCredentials(workspaceId: string): Promise<CredentialRow[]> {
  return db
    .select()
    .from(socialProviderCredentials)
    .where(
      and(
        eq(socialProviderCredentials.workspaceId, workspaceId),
        inArray(socialProviderCredentials.provider, [FACEBOOK_PROVIDER, INSTAGRAM_PROVIDER]),
        isNull(socialProviderCredentials.deletedAt),
      ),
    );
}

function publicPage(page: StoredPage): MetaPage {
  return {
    id: page.id,
    name: page.name,
    pictureUrl: page.pictureUrl,
    followersCount: page.followersCount,
    instagram: page.instagram,
  };
}

export async function getMetaSettings(workspaceId: string): Promise<MetaSettings> {
  const row = await appRow(workspaceId);
  const session = appSession(row);
  const creds = await pageCredentials(workspaceId);
  const assignment = (kind: AccountKind) => {
    const facebook = creds.find(cred => cred.provider === FACEBOOK_PROVIDER && cred.accountKind === kind);
    const instagram = creds.find(cred => cred.provider === INSTAGRAM_PROVIDER && cred.accountKind === kind);
    const pageId =
      facebook?.identifier ?? ((instagram?.session as { pageId?: string } | null)?.pageId ?? null);
    return pageId ? { pageId, facebook: Boolean(facebook), instagram: Boolean(instagram) } : null;
  };
  return {
    appConfigured: Boolean(row?.identifier && row.secret),
    appId: row?.identifier ?? null,
    appSecretPreview: row?.secret ? previewSecret(row.secret) : null,
    configId: session.configId ?? null,
    signedIn: Boolean(session.userToken),
    userName: session.userName ?? null,
    userTokenExpiresAt: session.userTokenExpiresAt ?? null,
    pages: (session.pages ?? []).map(publicPage),
    assignments: { personal: assignment("personal"), business: assignment("business") },
    graphVersion: META_GRAPH_VERSION,
    webhook: {
      callbackUrl: metaWebhookUrl(),
      verifyToken: row?.secret ? metaWebhookVerifyToken(row.secret) : null,
    },
  };
}

export async function updateMetaSettings(workspaceId: string, patch: UpdateMetaSettingsInput): Promise<MetaSettings> {
  const row = await appRow(workspaceId);
  const appId = patch.appId ?? row?.identifier ?? "";
  const appSecret = patch.appSecret ?? row?.secret ?? "";
  if (!appId || !appSecret) {
    throw new MetaApiError(400, "Add both the App ID and the App Secret", "meta_app_missing");
  }
  const session = appSession(row);
  // A different app invalidates the signed-in user and its Page tokens.
  const changedApp = Boolean(row && row.identifier !== appId);
  const nextSession: AppSession = changedApp ? {} : { ...session };
  if (patch.configId !== undefined) nextSession.configId = patch.configId?.trim() || null;
  await db
    .insert(socialProviderCredentials)
    .values({
      workspaceId,
      provider: META_APP_PROVIDER,
      accountKind: APP_KIND,
      identifier: appId,
      secret: appSecret,
      session: nextSession,
    })
    .onConflictDoUpdate({
      target: [
        socialProviderCredentials.workspaceId,
        socialProviderCredentials.provider,
        socialProviderCredentials.accountKind,
      ],
      set: { identifier: appId, secret: appSecret, session: nextSession, deletedAt: null, updatedAt: new Date() },
    });
  if (changedApp) await removeAllMetaAccounts(workspaceId);
  return getMetaSettings(workspaceId);
}

async function requireApp(workspaceId: string) {
  const row = await appRow(workspaceId);
  if (!row?.identifier || !row.secret) {
    throw new MetaApiError(
      400,
      "Add your Meta App ID and App Secret in Settings → Facebook & Instagram first",
      "meta_app_missing",
    );
  }
  return { row, appId: row.identifier, appSecret: row.secret, session: appSession(row) };
}

/** Start Facebook Login: store a one-time state and return the dialog URL. */
export async function authorizeMeta(workspaceId: string, redirectUri: string): Promise<{ url: string }> {
  const { appId, session } = await requireApp(workspaceId);
  const state = randomBytes(24).toString("hex");
  await saveAppSession(workspaceId, {
    ...session,
    oauthState: { value: state, expiresAt: Date.now() + STATE_TTL_MS, redirectUri },
  });
  return { url: metaDialogUrl({ appId, redirectUri, state, configId: session.configId }) };
}

function sameState(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

type PagesResponse = {
  data?: Array<{
    id: string;
    name?: string;
    access_token?: string;
    link?: string;
    followers_count?: number;
    fan_count?: number;
    picture?: { data?: { url?: string } };
    instagram_business_account?: {
      id: string;
      username?: string;
      profile_picture_url?: string;
      followers_count?: number;
    };
  }>;
};

const PAGE_FIELDS =
  "id,name,access_token,link,followers_count,fan_count,picture{url}," +
  "instagram_business_account{id,username,profile_picture_url,followers_count}";

async function fetchPages(auth: MetaAuth): Promise<StoredPage[]> {
  const body = await metaGraph.get<PagesResponse>("me/accounts", { fields: PAGE_FIELDS, limit: 100 }, auth);
  return (body.data ?? [])
    .filter(page => page.access_token)
    .map(page => ({
      id: page.id,
      name: page.name ?? "Facebook Page",
      accessToken: page.access_token as string,
      link: page.link ?? null,
      pictureUrl: page.picture?.data?.url ?? null,
      followersCount: page.followers_count ?? page.fan_count ?? null,
      instagram: page.instagram_business_account
        ? {
            id: page.instagram_business_account.id,
            username: page.instagram_business_account.username ?? "instagram",
            pictureUrl: page.instagram_business_account.profile_picture_url ?? null,
            followersCount: page.instagram_business_account.followers_count ?? null,
          }
        : null,
    }));
}

/** Finish Facebook Login: exchange the code, keep a long-lived token, list Pages. */
export async function completeMetaCallback(workspaceId: string, input: MetaCallbackInput): Promise<MetaSettings> {
  const { appId, appSecret, session } = await requireApp(workspaceId);
  const pending = session.oauthState;
  if (!pending || pending.expiresAt < Date.now() || !sameState(pending.value, input.state)) {
    throw new MetaApiError(400, "This Facebook sign-in link expired. Start Connect again.", "meta_state");
  }
  const short = await metaGraph.get<{ access_token: string }>(
    "oauth/access_token",
    {
      client_id: appId,
      client_secret: appSecret,
      // Must match the dialog's redirect_uri exactly; core kept it with the state.
      redirect_uri: pending.redirectUri ?? input.redirectUri,
      code: input.code,
    },
    null,
  );
  const long = await metaGraph.get<{ access_token: string; expires_in?: number }>(
    "oauth/access_token",
    {
      grant_type: "fb_exchange_token",
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: short.access_token,
    },
    null,
  );
  const auth = { token: long.access_token, appSecret };
  const [me, pages] = await Promise.all([
    metaGraph.get<{ id: string; name?: string }>("me", { fields: "id,name" }, auth),
    fetchPages(auth),
  ]);
  await saveAppSession(workspaceId, {
    configId: session.configId ?? null,
    userToken: long.access_token,
    userTokenExpiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000).toISOString() : null,
    userId: me.id,
    userName: me.name,
    pages,
  });

  // Refresh tokens of Pages already in use; auto-assign a lone Page to Business.
  const before = await getMetaSettings(workspaceId);
  let assigned = false;
  for (const kind of ["personal", "business"] as const) {
    const current = before.assignments[kind];
    if (!current) continue;
    assigned = true;
    const page = pages.find(entry => entry.id === current.pageId);
    if (page) await assignPage(workspaceId, kind, page, current);
  }
  if (!assigned && pages.length === 1 && pages[0]) {
    await assignPage(workspaceId, "business", pages[0], { facebook: true, instagram: true });
  }
  return getMetaSettings(workspaceId);
}

async function upsertAccountRow(
  workspaceId: string,
  input: {
    id: string;
    provider: string;
    platform: MetaPlatform;
    externalId: string;
    handle: string;
    displayName: string;
    url: string | null;
    avatarUrl: string | null;
    followersCount: number | null;
    capabilities: SocialCapabilities;
  },
) {
  const values = {
    platform: input.platform,
    handle: input.handle,
    displayName: input.displayName,
    url: input.url,
    avatarUrl: input.avatarUrl,
    followersCount: input.followersCount,
    capabilities: input.capabilities,
    disconnected: false,
    needsReconnect: false,
    updatedAt: new Date(),
  };
  await db
    .insert(socialAccounts)
    .values({
      id: input.id,
      workspaceId,
      relation: "connected",
      provider: input.provider,
      externalId: input.externalId,
      ...values,
    })
    .onConflictDoUpdate({ target: socialAccounts.id, set: { ...values, workspaceId, deletedAt: null } });
}

async function storeCredential(
  workspaceId: string,
  provider: string,
  accountKind: AccountKind,
  values: { identifier: string; secret: string; session: Record<string, unknown>; socialAccountId: string },
) {
  await db
    .insert(socialProviderCredentials)
    .values({ workspaceId, provider, accountKind, ...values })
    .onConflictDoUpdate({
      target: [
        socialProviderCredentials.workspaceId,
        socialProviderCredentials.provider,
        socialProviderCredentials.accountKind,
      ],
      set: { ...values, deletedAt: null, updatedAt: new Date() },
    });
}

async function hideAccounts(workspaceId: string, ids: string[]) {
  if (!ids.length) return;
  await db
    .update(socialAccounts)
    .set({ disconnected: true, deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(socialAccounts.workspaceId, workspaceId), inArray(socialAccounts.id, ids)));
}

async function clearKind(workspaceId: string, accountKind: AccountKind) {
  const creds = (await pageCredentials(workspaceId)).filter(cred => cred.accountKind === accountKind);
  for (const cred of creds) {
    await softDeleteCredential(workspaceId, cred.provider, accountKind);
  }
  await hideAccounts(
    workspaceId,
    creds.map(cred => cred.socialAccountId).filter((id): id is string => Boolean(id)),
  );
}

async function assignPage(
  workspaceId: string,
  accountKind: AccountKind,
  page: StoredPage,
  use: { facebook: boolean; instagram: boolean },
) {
  await clearKind(workspaceId, accountKind);
  if (use.facebook) {
    const id = facebookAccountRowId(page.id);
    await upsertAccountRow(workspaceId, {
      id,
      provider: FACEBOOK_PROVIDER,
      platform: "facebook",
      externalId: page.id,
      handle: page.name,
      displayName: page.name,
      url: page.link ?? `https://www.facebook.com/${page.id}`,
      avatarUrl: page.pictureUrl,
      followersCount: page.followersCount,
      capabilities: FACEBOOK_CAPABILITIES,
    });
    await storeCredential(workspaceId, FACEBOOK_PROVIDER, accountKind, {
      identifier: page.id,
      secret: page.accessToken,
      session: { pageId: page.id, name: page.name },
      socialAccountId: id,
    });
  }
  if (use.instagram && page.instagram) {
    const id = instagramAccountRowId(page.instagram.id);
    await upsertAccountRow(workspaceId, {
      id,
      provider: INSTAGRAM_PROVIDER,
      platform: "instagram",
      externalId: page.instagram.id,
      handle: page.instagram.username,
      displayName: page.instagram.username,
      url: `https://www.instagram.com/${page.instagram.username}/`,
      avatarUrl: page.instagram.pictureUrl,
      followersCount: page.instagram.followersCount,
      capabilities: INSTAGRAM_CAPABILITIES,
    });
    await storeCredential(workspaceId, INSTAGRAM_PROVIDER, accountKind, {
      identifier: page.instagram.id,
      secret: page.accessToken,
      session: { pageId: page.id, username: page.instagram.username },
      socialAccountId: id,
    });
  }
}

/** Put a Page (and its Instagram) in the Personal or Business bundle. */
export async function assignMetaPage(workspaceId: string, input: MetaAssignInput): Promise<MetaSettings> {
  if (!input.pageId) {
    await clearKind(workspaceId, input.accountKind);
    return getMetaSettings(workspaceId);
  }
  const { session } = await requireApp(workspaceId);
  const page = (session.pages ?? []).find(entry => entry.id === input.pageId);
  if (!page) {
    throw new MetaApiError(404, "That Page isn't in your Facebook sign-in. Connect again to refresh.", "meta_page");
  }
  const other: AccountKind = input.accountKind === "business" ? "personal" : "business";
  const clash = (await pageCredentials(workspaceId)).find(
    cred =>
      cred.accountKind === other &&
      (cred.provider === FACEBOOK_PROVIDER
        ? cred.identifier === page.id
        : (cred.session as { pageId?: string } | null)?.pageId === page.id),
  );
  if (clash) {
    throw new MetaApiError(
      409,
      `${page.name} is already used for ${other === "business" ? "Business" : "Personal"}`,
      "meta_page_in_use",
    );
  }
  if (!input.facebook && !(input.instagram && page.instagram)) {
    throw new MetaApiError(400, "Pick Facebook, Instagram, or both", "meta_nothing_selected");
  }
  await assignPage(workspaceId, input.accountKind, page, { facebook: input.facebook, instagram: input.instagram });
  return getMetaSettings(workspaceId);
}

async function removeAllMetaAccounts(workspaceId: string) {
  await clearKind(workspaceId, "personal");
  await clearKind(workspaceId, "business");
}

/** Forget the Meta user, its Pages and every Facebook/Instagram account (app stays). */
export async function signOutMeta(workspaceId: string): Promise<MetaSettings> {
  const row = await appRow(workspaceId);
  await removeAllMetaAccounts(workspaceId);
  if (row) await saveAppSession(workspaceId, { configId: appSession(row).configId ?? null });
  return getMetaSettings(workspaceId);
}

/** Network → Accounts disconnect for one Facebook/Instagram row. */
export async function disconnectMetaAccount(workspaceId: string, accountId: string): Promise<boolean> {
  if (!accountId.startsWith("facebook-page:") && !accountId.startsWith("instagram-account:")) return false;
  const creds = (await pageCredentials(workspaceId)).filter(cred => cred.socialAccountId === accountId);
  for (const cred of creds) {
    await softDeleteCredential(workspaceId, cred.provider, cred.accountKind);
  }
  await hideAccounts(workspaceId, [accountId]);
  return true;
}

export type MetaTarget = {
  platform: MetaPlatform;
  accountKind: AccountKind;
  /** Page id (Facebook) or Instagram user id. */
  objectId: string;
  pageId: string;
  auth: MetaAuth;
  account: {
    id: string;
    name: string;
    handle: string;
    avatarUrl: string | null;
    followersCount: number | null;
  };
};

/** Token + ids for a bundle's Facebook Page or Instagram account, or a clear 400. */
export async function metaTargetFor(
  workspaceId: string,
  platform: MetaPlatform,
  accountKind: AccountKind,
): Promise<MetaTarget> {
  const provider = platform === "facebook" ? FACEBOOK_PROVIDER : INSTAGRAM_PROVIDER;
  const [cred] = await db
    .select()
    .from(socialProviderCredentials)
    .where(credentialWhere(workspaceId, provider, accountKind))
    .limit(1);
  const label = platform === "facebook" ? "Facebook" : "Instagram";
  if (!cred) {
    throw new MetaApiError(
      400,
      `${label} isn't connected for ${accountKind === "business" ? "Business" : "Personal"}`,
      "not_connected",
    );
  }
  const app = await appRow(workspaceId);
  const [account] = cred.socialAccountId
    ? await db
        .select()
        .from(socialAccounts)
        .where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, cred.socialAccountId)))
        .limit(1)
    : [];
  const session = (cred.session as { pageId?: string; name?: string; username?: string } | null) ?? {};
  return {
    platform,
    accountKind,
    objectId: cred.identifier,
    pageId: session.pageId ?? cred.identifier,
    auth: { token: cred.secret, appSecret: app?.secret ?? null },
    account: {
      id: cred.socialAccountId ?? cred.identifier,
      name: account?.displayName ?? session.name ?? session.username ?? label,
      handle: account?.handle ?? session.username ?? session.name ?? label,
      avatarUrl: account?.avatarUrl ?? null,
      followersCount: account?.followersCount ?? null,
    },
  };
}
