import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";

import type { DevnullAccount, DevnullSettings, SocialCapabilities } from "@backsteros/contracts";

import { db } from "../../../db/index.js";
import { socialAccounts, socialProviderCredentials } from "../../../db/schema.js";
import {
  DEVNULL_ORIGIN,
  DevnullApiError,
  deviceFingerprint,
  devnullAuthorizeUrl,
  devnullRequest,
  generateDeviceKey,
  parseDevnullCallback,
  pkcePair,
  type DeviceKey,
} from "./client.js";

export const DEVNULL_PROVIDER = "devnull";
/** The sign-in in progress per bundle: its new key, PKCE verifier and state. */
const PENDING_PROVIDER = "devnull-pending";
const STATE_TTL_MS = 10 * 60 * 1000;

export type AccountKind = "personal" | "business";

export const DEVNULL_CAPABILITIES: SocialCapabilities = {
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

type Pending = { state: string; verifier: string; expiresAt: number };
type CredentialRow = typeof socialProviderCredentials.$inferSelect;

export const devnullAccountRowId = (userId: string) => `devnull-account:${userId}`;
const kindLabel = (kind: AccountKind) => (kind === "business" ? "Business" : "Personal");

function where(workspaceId: string, provider: string, accountKind: AccountKind) {
  return and(
    eq(socialProviderCredentials.workspaceId, workspaceId),
    eq(socialProviderCredentials.provider, provider),
    eq(socialProviderCredentials.accountKind, accountKind),
    isNull(socialProviderCredentials.deletedAt),
  );
}

async function row(workspaceId: string, provider: string, accountKind: AccountKind): Promise<CredentialRow | null> {
  const [found] = await db.select().from(socialProviderCredentials).where(where(workspaceId, provider, accountKind)).limit(1);
  return found ?? null;
}

async function upsert(
  workspaceId: string,
  provider: string,
  accountKind: AccountKind,
  values: { identifier: string; secret: string; session: Record<string, unknown>; socialAccountId?: string | null },
) {
  await db
    .insert(socialProviderCredentials)
    .values({ workspaceId, provider, accountKind, ...values })
    .onConflictDoUpdate({
      target: [socialProviderCredentials.workspaceId, socialProviderCredentials.provider, socialProviderCredentials.accountKind],
      set: { ...values, deletedAt: null, updatedAt: new Date() },
    });
}

async function clear(workspaceId: string, provider: string, accountKind: AccountKind) {
  await db
    .update(socialProviderCredentials)
    .set({ secret: "", session: null, socialAccountId: null, deletedAt: new Date(), updatedAt: new Date() })
    .where(where(workspaceId, provider, accountKind));
}

const publicAccount = (found: CredentialRow | null) => (found ? ((found.session as DevnullAccount | null) ?? null) : null);

export async function getDevnullSettings(workspaceId: string): Promise<DevnullSettings> {
  return {
    accounts: {
      personal: publicAccount(await row(workspaceId, DEVNULL_PROVIDER, "personal")),
      business: publicAccount(await row(workspaceId, DEVNULL_PROVIDER, "business")),
    },
  };
}

/** Makes a new device key and returns the approval page on dev-null for it. */
export async function authorizeDevnull(workspaceId: string, input: { accountKind: AccountKind }): Promise<{ url: string }> {
  const key = generateDeviceKey();
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(16).toString("hex");
  const pending: Pending = { state, verifier, expiresAt: Date.now() + STATE_TTL_MS };
  await upsert(workspaceId, PENDING_PROVIDER, input.accountKind, { identifier: "pending", secret: key.privateKeyPem, session: { ...pending } });
  return {
    url: devnullAuthorizeUrl({ fingerprint: deviceFingerprint(key), challenge, state, deviceName: `Firm (${kindLabel(input.accountKind)})` }),
  };
}

function sameState(expected: string, actual: string) {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

type DevnullMe = {
  id: string;
  handle: string;
  name?: string | null;
  avatar_url?: string | null;
  bio?: string | null;
  html_url?: string | null;
  followers_count?: number | null;
  terms_accepted?: boolean;
};

/** Redeems the approval from the pasted return link and enrolls the key as a device. */
export async function completeDevnullCallback(workspaceId: string, input: { accountKind: AccountKind; link: string }): Promise<DevnullSettings> {
  const pendingRow = await row(workspaceId, PENDING_PROVIDER, input.accountKind);
  const pending = (pendingRow?.session as Pending | null) ?? null;
  if (!pendingRow || !pending || pending.expiresAt < Date.now()) {
    throw new DevnullApiError(400, "This dev-null approval expired. Start Connect again.", "devnull_state");
  }
  const { code, state } = parseDevnullCallback(input.link);
  if (!sameState(pending.state, state)) {
    throw new DevnullApiError(400, "That link is from another Connect attempt. Paste the newest one, or start Connect again.", "devnull_state");
  }
  const key: DeviceKey = { privateKeyPem: pendingRow.secret };
  const enrolled = await devnullRequest<{ data?: DevnullMe }>(key, "POST", "/api/v1/devices", {
    body: { code, code_verifier: pending.verifier },
  });
  const me = enrolled.data;
  if (!me?.id || !me.handle) throw new DevnullApiError(502, "dev-null didn't confirm the account", "devnull_bad_request");
  await clear(workspaceId, PENDING_PROVIDER, input.accountKind);

  const other: AccountKind = input.accountKind === "business" ? "personal" : "business";
  if (publicAccount(await row(workspaceId, DEVNULL_PROVIDER, other))?.userId === me.id) {
    throw new DevnullApiError(409, `@${me.handle} is already connected for ${kindLabel(other)}`, "devnull_in_use");
  }
  const id = devnullAccountRowId(me.id);
  const account: DevnullAccount = {
    userId: me.id,
    handle: me.handle,
    displayName: me.name?.trim() || me.handle,
    avatarUrl: me.avatar_url ?? null,
    url: me.html_url ?? `${DEVNULL_ORIGIN}/@${me.handle}`,
    fingerprint: deviceFingerprint(key),
  };
  const accountValues = {
    platform: "dev-null",
    handle: me.handle,
    displayName: account.displayName,
    url: account.url,
    avatarUrl: account.avatarUrl,
    bio: me.bio ?? null,
    followersCount: me.followers_count ?? null,
    capabilities: DEVNULL_CAPABILITIES,
    disconnected: false,
    needsReconnect: false,
    updatedAt: new Date(),
  };
  await db
    .insert(socialAccounts)
    .values({ id, workspaceId, relation: "connected", provider: DEVNULL_PROVIDER, externalId: me.id, ...accountValues })
    .onConflictDoUpdate({ target: socialAccounts.id, set: { ...accountValues, workspaceId, deletedAt: null } });
  await upsert(workspaceId, DEVNULL_PROVIDER, input.accountKind, { identifier: me.id, secret: key.privateKeyPem, session: { ...account }, socialAccountId: id });
  return getDevnullSettings(workspaceId);
}

export async function disconnectDevnullKind(workspaceId: string, accountKind: AccountKind): Promise<DevnullSettings> {
  const found = await row(workspaceId, DEVNULL_PROVIDER, accountKind);
  if (found) {
    await clear(workspaceId, DEVNULL_PROVIDER, accountKind);
    if (found.socialAccountId) {
      await db
        .update(socialAccounts)
        .set({ disconnected: true, deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, found.socialAccountId)));
    }
  }
  return getDevnullSettings(workspaceId);
}

export async function disconnectDevnullAccount(workspaceId: string, accountId: string): Promise<boolean> {
  if (!accountId.startsWith("devnull-account:")) return false;
  for (const kind of ["personal", "business"] as const) {
    if ((await row(workspaceId, DEVNULL_PROVIDER, kind))?.socialAccountId === accountId) await disconnectDevnullKind(workspaceId, kind);
  }
  return true;
}

export type DevnullTarget = {
  accountKind: AccountKind;
  key: DeviceKey;
  account: { id: string; userId: string; name: string; handle: string; avatarUrl: string | null; followersCount: number | null };
};

export async function devnullTargetFor(workspaceId: string, accountKind: AccountKind): Promise<DevnullTarget> {
  const found = await row(workspaceId, DEVNULL_PROVIDER, accountKind);
  const session = publicAccount(found);
  if (!found || !session) {
    throw new DevnullApiError(400, `Dev-null isn't connected for ${kindLabel(accountKind)}`, "not_connected");
  }
  const [account] = found.socialAccountId
    ? await db.select().from(socialAccounts).where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, found.socialAccountId))).limit(1)
    : [];
  return {
    accountKind,
    key: { privateKeyPem: found.secret },
    account: {
      id: found.socialAccountId ?? found.identifier,
      userId: session.userId,
      name: session.displayName,
      handle: session.handle,
      avatarUrl: session.avatarUrl,
      followersCount: account?.followersCount ?? null,
    },
  };
}
