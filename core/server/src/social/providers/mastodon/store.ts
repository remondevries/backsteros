import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";

import type { MastodonAccount, MastodonSettings, SocialCapabilities } from "@backsteros/contracts";

import { db } from "../../../db/index.js";
import { socialAccounts, socialProviderCredentials } from "../../../db/schema.js";
import {
  exchangeMastodonCode,
  MASTODON_SCOPES,
  MastodonApiError,
  mastodonAuthorizeUrl,
  mastodonRequest,
  registerMastodonApp,
} from "./client.js";

export const MASTODON_PROVIDER = "mastodon";
/** One row: Firm's app per server, plus the sign-in in progress. */
const APPS_PROVIDER = "mastodon-apps";
const APPS_KIND = "app";
const STATE_TTL_MS = 15 * 60 * 1000;

export type AccountKind = "personal" | "business";

export const MASTODON_CAPABILITIES: SocialCapabilities = {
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

type AppRecord = { clientId: string; clientSecret: string; redirectUri: string };
type AppsSession = {
  /** Keyed by `${instance} ${redirectUri}`. */
  apps?: Record<string, AppRecord>;
  pending?: { state: string; instance: string; accountKind: AccountKind; redirectUri: string; expiresAt: number };
};
type AccountSession = MastodonAccount;
type CredentialRow = typeof socialProviderCredentials.$inferSelect;

export const mastodonAccountRowId = (instance: string, accountId: string) => `mastodon-account:${accountId}@${instance}`;

function where(workspaceId: string, provider: string, accountKind?: string) {
  return and(
    eq(socialProviderCredentials.workspaceId, workspaceId),
    eq(socialProviderCredentials.provider, provider),
    isNull(socialProviderCredentials.deletedAt),
    ...(accountKind ? [eq(socialProviderCredentials.accountKind, accountKind)] : []),
  );
}

async function appsRow(workspaceId: string) {
  const [row] = await db.select().from(socialProviderCredentials).where(where(workspaceId, APPS_PROVIDER, APPS_KIND)).limit(1);
  return row ?? null;
}

async function saveApps(workspaceId: string, session: AppsSession) {
  await db
    .insert(socialProviderCredentials)
    .values({ workspaceId, provider: APPS_PROVIDER, accountKind: APPS_KIND, identifier: "apps", secret: "apps", session })
    .onConflictDoUpdate({
      target: [socialProviderCredentials.workspaceId, socialProviderCredentials.provider, socialProviderCredentials.accountKind],
      set: { session, deletedAt: null, updatedAt: new Date() },
    });
}

async function accountRow(workspaceId: string, accountKind: AccountKind): Promise<CredentialRow | null> {
  const [row] = await db.select().from(socialProviderCredentials).where(where(workspaceId, MASTODON_PROVIDER, accountKind)).limit(1);
  return row ?? null;
}

const publicAccount = (row: CredentialRow | null) => (row ? ((row.session as AccountSession | null) ?? null) : null);

export async function getMastodonSettings(workspaceId: string): Promise<MastodonSettings> {
  return {
    accounts: {
      personal: publicAccount(await accountRow(workspaceId, "personal")),
      business: publicAccount(await accountRow(workspaceId, "business")),
    },
    scopes: [...MASTODON_SCOPES],
  };
}

export async function authorizeMastodon(
  workspaceId: string,
  input: { instance: string; redirectUri: string; accountKind: AccountKind },
): Promise<{ url: string }> {
  const session = ((await appsRow(workspaceId))?.session as AppsSession | null) ?? {};
  const key = `${input.instance} ${input.redirectUri}`;
  const app = session.apps?.[key] ?? { ...(await registerMastodonApp(input.instance, input.redirectUri)), redirectUri: input.redirectUri };
  const state = randomBytes(24).toString("hex");
  await saveApps(workspaceId, {
    apps: { ...session.apps, [key]: app },
    pending: { state, instance: input.instance, accountKind: input.accountKind, redirectUri: input.redirectUri, expiresAt: Date.now() + STATE_TTL_MS },
  });
  return { url: mastodonAuthorizeUrl({ instance: input.instance, clientId: app.clientId, redirectUri: input.redirectUri, state }) };
}

function sameState(expected: string, actual: string) {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

type MastodonMe = {
  id: string;
  username: string;
  acct: string;
  display_name?: string;
  avatar?: string;
  url?: string;
  note?: string;
  followers_count?: number;
};

export async function completeMastodonCallback(workspaceId: string, input: { code: string; state: string }): Promise<MastodonSettings> {
  const session = ((await appsRow(workspaceId))?.session as AppsSession | null) ?? {};
  const pending = session.pending;
  if (!pending || pending.expiresAt < Date.now() || !sameState(pending.state, input.state)) {
    throw new MastodonApiError(400, "This Mastodon sign-in link expired. Start Connect again.", "mastodon_state");
  }
  const app = session.apps?.[`${pending.instance} ${pending.redirectUri}`];
  if (!app) throw new MastodonApiError(400, "Start Connect again.", "mastodon_state");
  const token = await exchangeMastodonCode({ instance: pending.instance, clientId: app.clientId, clientSecret: app.clientSecret, code: input.code, redirectUri: pending.redirectUri });
  const me = await mastodonRequest<MastodonMe>(pending.instance, "GET", "/api/v1/accounts/verify_credentials", { token });
  const other: AccountKind = pending.accountKind === "business" ? "personal" : "business";
  const otherAccount = publicAccount(await accountRow(workspaceId, other));
  if (otherAccount?.accountId === me.id && otherAccount.instance === pending.instance) {
    throw new MastodonApiError(409, `@${me.username} is already connected for ${other === "business" ? "Business" : "Personal"}`, "mastodon_in_use");
  }
  const id = mastodonAccountRowId(pending.instance, me.id);
  const account: AccountSession = {
    instance: pending.instance,
    accountId: me.id,
    username: `${me.username}@${pending.instance}`,
    displayName: me.display_name?.trim() || me.username,
    avatarUrl: me.avatar ?? null,
    url: me.url ?? null,
  };
  const accountValues = {
    platform: "mastodon",
    handle: account.username,
    displayName: account.displayName,
    url: account.url,
    avatarUrl: account.avatarUrl,
    bio: me.note ?? null,
    followersCount: me.followers_count ?? null,
    capabilities: MASTODON_CAPABILITIES,
    disconnected: false,
    needsReconnect: false,
    updatedAt: new Date(),
  };
  await db
    .insert(socialAccounts)
    .values({ id, workspaceId, relation: "connected", provider: MASTODON_PROVIDER, externalId: me.id, ...accountValues })
    .onConflictDoUpdate({ target: socialAccounts.id, set: { ...accountValues, workspaceId, deletedAt: null } });
  await db
    .insert(socialProviderCredentials)
    .values({ workspaceId, provider: MASTODON_PROVIDER, accountKind: pending.accountKind, identifier: `${me.id}@${pending.instance}`, secret: token, session: account, socialAccountId: id })
    .onConflictDoUpdate({
      target: [socialProviderCredentials.workspaceId, socialProviderCredentials.provider, socialProviderCredentials.accountKind],
      set: { identifier: `${me.id}@${pending.instance}`, secret: token, session: account, socialAccountId: id, deletedAt: null, updatedAt: new Date() },
    });
  await saveApps(workspaceId, { apps: session.apps });
  return getMastodonSettings(workspaceId);
}

export async function disconnectMastodonKind(workspaceId: string, accountKind: AccountKind): Promise<MastodonSettings> {
  const row = await accountRow(workspaceId, accountKind);
  if (row) {
    await db
      .update(socialProviderCredentials)
      .set({ secret: "", session: null, socialAccountId: null, deletedAt: new Date(), updatedAt: new Date() })
      .where(where(workspaceId, MASTODON_PROVIDER, accountKind));
    if (row.socialAccountId) {
      await db
        .update(socialAccounts)
        .set({ disconnected: true, deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, row.socialAccountId)));
    }
  }
  return getMastodonSettings(workspaceId);
}

export async function disconnectMastodonAccount(workspaceId: string, accountId: string): Promise<boolean> {
  if (!accountId.startsWith("mastodon-account:")) return false;
  for (const kind of ["personal", "business"] as const) {
    if ((await accountRow(workspaceId, kind))?.socialAccountId === accountId) await disconnectMastodonKind(workspaceId, kind);
  }
  return true;
}

export type MastodonTarget = {
  accountKind: AccountKind;
  instance: string;
  token: string;
  account: { id: string; accountId: string; name: string; handle: string; avatarUrl: string | null; followersCount: number | null };
};

export async function mastodonTargetFor(workspaceId: string, accountKind: AccountKind): Promise<MastodonTarget> {
  const row = await accountRow(workspaceId, accountKind);
  const session = publicAccount(row);
  if (!row || !session) {
    throw new MastodonApiError(400, `Mastodon isn't connected for ${accountKind === "business" ? "Business" : "Personal"}`, "not_connected");
  }
  const [account] = row.socialAccountId
    ? await db.select().from(socialAccounts).where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, row.socialAccountId))).limit(1)
    : [];
  return {
    accountKind,
    instance: session.instance,
    token: row.secret,
    account: {
      id: row.socialAccountId ?? row.identifier,
      accountId: session.accountId,
      name: session.displayName,
      handle: session.username,
      avatarUrl: session.avatarUrl,
      followersCount: account?.followersCount ?? null,
    },
  };
}
