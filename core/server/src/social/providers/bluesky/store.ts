import { and, eq, isNull } from "drizzle-orm";

import type { SocialCapabilities } from "@backsteros/contracts";

import { db } from "../../../db/index.js";
import { socialAccounts, socialProviderCredentials } from "../../../db/schema.js";
import {
  BlueskyApiError,
  BlueskyClient,
  createBlueskySession,
  type BlueskySession,
} from "./client.js";

export const BLUESKY_PROVIDER = "bluesky";

export type AccountKind = "personal" | "business";

/** What a Bluesky account can do through Network (no edit, no scheduling yet). */
export const BLUESKY_CAPABILITIES: SocialCapabilities = {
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

export function blueskyAccountRowId(did: string): string {
  return `bluesky-account:${did}`;
}

type CredentialRow = typeof socialProviderCredentials.$inferSelect;

function sessionFromRow(row: CredentialRow): BlueskySession | null {
  const session = row.session as Partial<BlueskySession> | null;
  if (
    !session?.did ||
    !session.handle ||
    !session.accessJwt ||
    !session.refreshJwt ||
    !session.pds
  ) {
    return null;
  }
  return session as BlueskySession;
}

export async function listBlueskyCredentials(workspaceId: string): Promise<CredentialRow[]> {
  return db
    .select()
    .from(socialProviderCredentials)
    .where(
      and(
        eq(socialProviderCredentials.workspaceId, workspaceId),
        eq(socialProviderCredentials.provider, BLUESKY_PROVIDER),
        isNull(socialProviderCredentials.deletedAt),
      ),
    );
}

async function getCredentialRow(workspaceId: string, accountKind: AccountKind) {
  const [row] = await db
    .select()
    .from(socialProviderCredentials)
    .where(
      and(
        eq(socialProviderCredentials.workspaceId, workspaceId),
        eq(socialProviderCredentials.provider, BLUESKY_PROVIDER),
        eq(socialProviderCredentials.accountKind, accountKind),
        isNull(socialProviderCredentials.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function saveSession(workspaceId: string, accountKind: AccountKind, session: BlueskySession) {
  await db
    .update(socialProviderCredentials)
    .set({ session, updatedAt: new Date() })
    .where(
      and(
        eq(socialProviderCredentials.workspaceId, workspaceId),
        eq(socialProviderCredentials.provider, BLUESKY_PROVIDER),
        eq(socialProviderCredentials.accountKind, accountKind),
      ),
    );
}

function serviceOf(row: CredentialRow): string | undefined {
  const service = (row.session as { service?: unknown } | null)?.service;
  return typeof service === "string" ? service : undefined;
}

/** Authenticated client for the bundle's Bluesky account, or a clear 400. */
export async function blueskyClientFor(
  workspaceId: string,
  accountKind: AccountKind,
): Promise<BlueskyClient> {
  const row = await getCredentialRow(workspaceId, accountKind);
  if (!row) {
    throw new BlueskyApiError(
      400,
      `Bluesky isn't connected for ${accountKind === "business" ? "Business" : "Personal"}`,
      "not_connected",
    );
  }
  const reauthenticate = async () => {
    const session = await createBlueskySession({
      identifier: row.identifier,
      password: row.secret,
      service: serviceOf(row),
    });
    return session;
  };
  const session = sessionFromRow(row) ?? (await reauthenticate());
  if (!sessionFromRow(row)) await saveSession(workspaceId, accountKind, session);
  return new BlueskyClient(session, {
    onSession: next => saveSession(workspaceId, accountKind, next),
    reauthenticate,
  });
}

type ProfileView = {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  description?: string;
  followersCount?: number;
};

/** Upsert the account row from a fresh profile read. */
export async function upsertBlueskyAccount(workspaceId: string, profile: ProfileView) {
  const id = blueskyAccountRowId(profile.did);
  const values = {
    platform: "bluesky",
    handle: profile.handle,
    displayName: profile.displayName?.trim() || profile.handle,
    url: `https://bsky.app/profile/${profile.handle}`,
    avatarUrl: profile.avatar ?? null,
    bio: profile.description?.trim() || null,
    followersCount: profile.followersCount ?? null,
    capabilities: BLUESKY_CAPABILITIES,
    disconnected: false,
    needsReconnect: false,
    updatedAt: new Date(),
  };
  await db
    .insert(socialAccounts)
    .values({
      id,
      workspaceId,
      relation: "connected",
      provider: BLUESKY_PROVIDER,
      externalId: profile.did,
      ...values,
    })
    .onConflictDoUpdate({
      target: socialAccounts.id,
      set: { ...values, workspaceId, deletedAt: null },
    });
  return id;
}

/** Sign in, store the credentials + session, and create the account row. */
export async function connectBlueskyAccount(
  workspaceId: string,
  input: { accountKind: AccountKind; identifier: string; appPassword: string; service?: string },
) {
  const session = await createBlueskySession({
    identifier: input.identifier,
    password: input.appPassword,
    service: input.service,
  });
  const others = await listBlueskyCredentials(workspaceId);
  const clash = others.find(
    row =>
      row.accountKind !== input.accountKind &&
      (row.session as { did?: string } | null)?.did === session.did,
  );
  if (clash) {
    throw new BlueskyApiError(
      409,
      `This Bluesky account is already connected as ${clash.accountKind === "business" ? "Business" : "Personal"}`,
      "already_connected",
    );
  }

  const client = new BlueskyClient(session, {
    onSession: async () => undefined,
    reauthenticate: async () => session,
  });
  const profile = await client.get<ProfileView>("app.bsky.actor.getProfile", { actor: session.did });
  const socialAccountId = await upsertBlueskyAccount(workspaceId, profile);
  const stored = { ...session, ...(input.service ? { service: input.service } : {}) };

  await db
    .insert(socialProviderCredentials)
    .values({
      workspaceId,
      provider: BLUESKY_PROVIDER,
      accountKind: input.accountKind,
      identifier: input.identifier,
      secret: input.appPassword,
      session: stored,
      socialAccountId,
    })
    .onConflictDoUpdate({
      target: [
        socialProviderCredentials.workspaceId,
        socialProviderCredentials.provider,
        socialProviderCredentials.accountKind,
      ],
      set: {
        identifier: input.identifier,
        secret: input.appPassword,
        session: stored,
        socialAccountId,
        deletedAt: null,
        updatedAt: new Date(),
      },
    });
  return socialAccountId;
}

/** Remove the sign-in and hide the account. Returns false when it isn't Bluesky. */
export async function disconnectBlueskyAccount(workspaceId: string, accountId: string) {
  if (!accountId.startsWith("bluesky-account:")) return false;
  // Soft delete so the disconnect replicates to the peer core.
  await db
    .update(socialProviderCredentials)
    .set({ secret: "", session: null, socialAccountId: null, deletedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(socialProviderCredentials.workspaceId, workspaceId),
        eq(socialProviderCredentials.provider, BLUESKY_PROVIDER),
        eq(socialProviderCredentials.socialAccountId, accountId),
      ),
    );
  await db
    .update(socialAccounts)
    .set({ disconnected: true, deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, accountId)));
  return true;
}

/** Account row id → bundle, for settings summaries. */
export async function blueskyAccountKinds(workspaceId: string): Promise<Map<string, AccountKind>> {
  const rows = await listBlueskyCredentials(workspaceId);
  const map = new Map<string, AccountKind>();
  for (const row of rows) {
    if (row.socialAccountId) {
      map.set(row.socialAccountId, row.accountKind === "business" ? "business" : "personal");
    }
  }
  return map;
}
