import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type {
  LinkedInAssignInput,
  LinkedInCallbackInput,
  LinkedInOrganization,
  LinkedInSettings,
  LinkedInTarget,
  SocialCapabilities,
  UpdateLinkedInSettingsInput,
} from "@backsteros/contracts";

import { db } from "../../../db/index.js";
import { socialAccounts, socialProviderCredentials } from "../../../db/schema.js";
import {
  exchangeLinkedInCode,
  LINKEDIN_MEMBER_SCOPES,
  LINKEDIN_ORGANIZATION_SCOPES,
  LINKEDIN_VERSION,
  LinkedInApiError,
  linkedInAuthorizeUrl,
  linkedInRequest,
} from "./client.js";

/** App row: Client ID / secret, the signed-in member and their token. */
export const LINKEDIN_APP_PROVIDER = "linkedin-app";
/** One row per bundle: what Personal / Business posts as. */
export const LINKEDIN_PROVIDER = "linkedin";
const APP_KIND = "app";
const STATE_TTL_MS = 15 * 60 * 1000;

export type AccountKind = "personal" | "business";

/** Direct LinkedIn: publish + delete. Reading stays on Zernio until approval. */
export const LINKEDIN_DIRECT_CAPABILITIES: SocialCapabilities = {
  publish: true,
  schedule: false,
  editPost: false,
  deletePost: true,
  readComments: false,
  replyComments: false,
  hideComments: false,
  deleteComments: false,
  dms: false,
  dmWebhooks: false,
  analytics: "none",
  reviews: false,
};

export const linkedInMemberRowId = (sub: string) => `linkedin-member:${sub}`;
export const linkedInOrganizationRowId = (id: string) => `linkedin-org:${id}`;

type AppSession = {
  organizationsEnabled?: boolean;
  accessToken?: string;
  tokenExpiresAt?: string | null;
  scope?: string | null;
  member?: { sub: string; name: string; pictureUrl: string | null };
  organizations?: LinkedInOrganization[];
  oauthState?: { value: string; expiresAt: number; redirectUri: string };
};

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
  const [row] = await db.select().from(socialProviderCredentials).where(where(workspaceId, LINKEDIN_APP_PROVIDER, APP_KIND)).limit(1);
  return row ?? null;
}

function sessionOf(row: CredentialRow | null): AppSession {
  return (row?.session as AppSession | null) ?? {};
}

async function saveSession(workspaceId: string, session: AppSession) {
  await db
    .update(socialProviderCredentials)
    .set({ session, updatedAt: new Date() })
    .where(where(workspaceId, LINKEDIN_APP_PROVIDER, APP_KIND));
}

async function bundleRows(workspaceId: string): Promise<CredentialRow[]> {
  return db.select().from(socialProviderCredentials).where(where(workspaceId, LINKEDIN_PROVIDER));
}

function targetOf(row: CredentialRow | undefined): LinkedInTarget | null {
  const target = (row?.session as { target?: LinkedInTarget } | null)?.target;
  return target?.type === "member" || target?.type === "organization" ? target : null;
}

function preview(secret: string): string {
  return secret.length <= 8 ? "••••" : `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}

/** Scopes the next sign-in asks for. */
export function linkedInScopes(organizationsEnabled: boolean): string[] {
  return [...LINKEDIN_MEMBER_SCOPES, ...(organizationsEnabled ? LINKEDIN_ORGANIZATION_SCOPES : [])];
}

export async function getLinkedInSettings(workspaceId: string): Promise<LinkedInSettings> {
  const row = await appRow(workspaceId);
  const session = sessionOf(row);
  const bundles = await bundleRows(workspaceId);
  const assignment = (kind: AccountKind) => targetOf(bundles.find(entry => entry.accountKind === kind));
  const organizationsEnabled = Boolean(session.organizationsEnabled);
  return {
    appConfigured: Boolean(row?.identifier && row.secret),
    clientId: row?.identifier ?? null,
    clientSecretPreview: row?.secret ? preview(row.secret) : null,
    organizationsEnabled,
    signedIn: Boolean(session.accessToken && session.member),
    memberName: session.member?.name ?? null,
    memberAvatarUrl: session.member?.pictureUrl ?? null,
    tokenExpiresAt: session.tokenExpiresAt ?? null,
    organizations: organizationsEnabled ? (session.organizations ?? []) : [],
    assignments: { personal: assignment("personal"), business: assignment("business") },
    scopes: linkedInScopes(organizationsEnabled),
    apiVersion: LINKEDIN_VERSION,
  };
}

export async function updateLinkedInSettings(
  workspaceId: string,
  patch: UpdateLinkedInSettingsInput,
): Promise<LinkedInSettings> {
  const row = await appRow(workspaceId);
  const clientId = patch.clientId ?? row?.identifier ?? "";
  const clientSecret = patch.clientSecret ?? row?.secret ?? "";
  if (!clientId || !clientSecret) {
    throw new LinkedInApiError(400, "Add both the Client ID and the Client Secret", "linkedin_app_missing");
  }
  // A different app invalidates the member token and every bundle.
  const changedApp = Boolean(row && row.identifier !== clientId);
  const session: AppSession = changedApp ? {} : { ...sessionOf(row) };
  if (patch.organizationsEnabled !== undefined) session.organizationsEnabled = patch.organizationsEnabled;
  await db
    .insert(socialProviderCredentials)
    .values({ workspaceId, provider: LINKEDIN_APP_PROVIDER, accountKind: APP_KIND, identifier: clientId, secret: clientSecret, session })
    .onConflictDoUpdate({
      target: [socialProviderCredentials.workspaceId, socialProviderCredentials.provider, socialProviderCredentials.accountKind],
      set: { identifier: clientId, secret: clientSecret, session, deletedAt: null, updatedAt: new Date() },
    });
  if (changedApp) await clearBundles(workspaceId);
  return getLinkedInSettings(workspaceId);
}

async function requireApp(workspaceId: string) {
  const row = await appRow(workspaceId);
  if (!row?.identifier || !row.secret) {
    throw new LinkedInApiError(400, "Add your LinkedIn Client ID and Client Secret in Settings → LinkedIn first", "linkedin_app_missing");
  }
  return { clientId: row.identifier, clientSecret: row.secret, session: sessionOf(row) };
}

export async function authorizeLinkedIn(workspaceId: string, redirectUri: string): Promise<{ url: string }> {
  const { clientId, session } = await requireApp(workspaceId);
  const state = randomBytes(24).toString("hex");
  await saveSession(workspaceId, { ...session, oauthState: { value: state, expiresAt: Date.now() + STATE_TTL_MS, redirectUri } });
  return {
    url: linkedInAuthorizeUrl({ clientId, redirectUri, state, scopes: linkedInScopes(Boolean(session.organizationsEnabled)) }),
  };
}

function sameState(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Pages the member administers (Community Management API only). */
async function fetchOrganizations(token: string): Promise<LinkedInOrganization[]> {
  const acls = await linkedInRequest<{ elements?: Array<{ organization?: string }> }>(
    token,
    "GET",
    "/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=50",
  );
  const ids = [
    ...new Set(
      (acls.body.elements ?? [])
        .map(entry => entry.organization?.match(/^urn:li:organization:(\d+)$/)?.[1])
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  return Promise.all(
    ids.map(async id => {
      try {
        const org = await linkedInRequest<{ localizedName?: string; vanityName?: string }>(token, "GET", `/rest/organizations/${id}`);
        return { id, name: org.body.localizedName ?? org.body.vanityName ?? `Page ${id}`, logoUrl: null };
      } catch {
        return { id, name: `Page ${id}`, logoUrl: null };
      }
    }),
  );
}

export async function completeLinkedInCallback(workspaceId: string, input: LinkedInCallbackInput): Promise<LinkedInSettings> {
  const { clientId, clientSecret, session } = await requireApp(workspaceId);
  const pending = session.oauthState;
  if (!pending || pending.expiresAt < Date.now() || !sameState(pending.value, input.state)) {
    throw new LinkedInApiError(400, "This LinkedIn sign-in link expired. Start Connect again.", "linkedin_state");
  }
  const token = await exchangeLinkedInCode({ clientId, clientSecret, code: input.code, redirectUri: pending.redirectUri });
  const me = await linkedInRequest<{ sub: string; name?: string; given_name?: string; family_name?: string; picture?: string }>(
    token.accessToken,
    "GET",
    "/v2/userinfo",
  );
  const member = {
    sub: me.body.sub,
    name: me.body.name || [me.body.given_name, me.body.family_name].filter(Boolean).join(" ") || "LinkedIn member",
    pictureUrl: me.body.picture ?? null,
  };
  const organizations = session.organizationsEnabled ? await fetchOrganizations(token.accessToken) : [];
  await saveSession(workspaceId, {
    organizationsEnabled: session.organizationsEnabled ?? false,
    accessToken: token.accessToken,
    tokenExpiresAt: token.expiresIn ? new Date(Date.now() + token.expiresIn * 1000).toISOString() : null,
    scope: token.scope,
    member,
    organizations,
  });
  // Keep existing bundles fresh; a first sign-in puts the profile in Personal.
  const before = await getLinkedInSettings(workspaceId);
  if (!before.assignments.personal && !before.assignments.business) {
    await assign(workspaceId, "personal", { type: "member" });
  } else {
    for (const kind of ["personal", "business"] as const) {
      const target = before.assignments[kind];
      if (target) await assign(workspaceId, kind, target);
    }
  }
  return getLinkedInSettings(workspaceId);
}

async function hideAccount(workspaceId: string, id: string | null) {
  if (!id) return;
  await db
    .update(socialAccounts)
    .set({ disconnected: true, deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.id, id)));
}

async function clearBundle(workspaceId: string, accountKind: AccountKind) {
  const [row] = (await bundleRows(workspaceId)).filter(entry => entry.accountKind === accountKind);
  if (!row) return;
  await db
    .update(socialProviderCredentials)
    .set({ secret: "", session: null, socialAccountId: null, deletedAt: new Date(), updatedAt: new Date() })
    .where(where(workspaceId, LINKEDIN_PROVIDER, accountKind));
  // Another bundle may still post as the same profile or page.
  const stillUsed = (await bundleRows(workspaceId)).some(entry => entry.socialAccountId === row.socialAccountId);
  if (!stillUsed) await hideAccount(workspaceId, row.socialAccountId);
}

async function clearBundles(workspaceId: string) {
  await clearBundle(workspaceId, "personal");
  await clearBundle(workspaceId, "business");
}

async function assign(workspaceId: string, accountKind: AccountKind, target: LinkedInTarget) {
  const { session } = await requireApp(workspaceId);
  if (!session.member) throw new LinkedInApiError(400, "Sign in with LinkedIn first", "linkedin_signed_out");
  let account: { id: string; externalId: string; urn: string; name: string; handle: string; url: string; avatarUrl: string | null };
  if (target.type === "member") {
    account = {
      id: linkedInMemberRowId(session.member.sub),
      externalId: session.member.sub,
      urn: `urn:li:person:${session.member.sub}`,
      name: session.member.name,
      handle: session.member.name,
      url: "https://www.linkedin.com/in/me/",
      avatarUrl: session.member.pictureUrl,
    };
  } else {
    if (!session.organizationsEnabled) {
      throw new LinkedInApiError(400, "Company pages need LinkedIn's approval first. Turn on Company pages approved, then connect again.", "linkedin_organizations_off");
    }
    const organization = (session.organizations ?? []).find(entry => entry.id === target.organizationId);
    if (!organization) {
      throw new LinkedInApiError(404, "That page isn't in your LinkedIn sign-in. Connect again to refresh.", "linkedin_organization");
    }
    account = {
      id: linkedInOrganizationRowId(organization.id),
      externalId: organization.id,
      urn: `urn:li:organization:${organization.id}`,
      name: organization.name,
      handle: organization.name,
      url: `https://www.linkedin.com/company/${organization.id}/`,
      avatarUrl: organization.logoUrl,
    };
  }
  const values = {
    platform: "linkedin",
    handle: account.handle,
    displayName: account.name,
    url: account.url,
    avatarUrl: account.avatarUrl,
    capabilities: LINKEDIN_DIRECT_CAPABILITIES,
    disconnected: false,
    needsReconnect: false,
    updatedAt: new Date(),
  };
  await db
    .insert(socialAccounts)
    .values({ id: account.id, workspaceId, relation: "connected", provider: LINKEDIN_PROVIDER, externalId: account.externalId, ...values })
    .onConflictDoUpdate({ target: socialAccounts.id, set: { ...values, workspaceId, deletedAt: null } });
  await db
    .insert(socialProviderCredentials)
    .values({
      workspaceId,
      provider: LINKEDIN_PROVIDER,
      accountKind,
      identifier: account.urn,
      // The token lives on the app row; one sign-in serves every bundle.
      secret: "app",
      session: { target, name: account.name },
      socialAccountId: account.id,
    })
    .onConflictDoUpdate({
      target: [socialProviderCredentials.workspaceId, socialProviderCredentials.provider, socialProviderCredentials.accountKind],
      set: { identifier: account.urn, secret: "app", session: { target, name: account.name }, socialAccountId: account.id, deletedAt: null, updatedAt: new Date() },
    });
}

/** Put your profile or a company page in Personal / Business (null: back to Zernio). */
export async function assignLinkedIn(workspaceId: string, input: LinkedInAssignInput): Promise<LinkedInSettings> {
  if (!input.target) {
    await clearBundle(workspaceId, input.accountKind);
    return getLinkedInSettings(workspaceId);
  }
  const other: AccountKind = input.accountKind === "business" ? "personal" : "business";
  const otherTarget = targetOf((await bundleRows(workspaceId)).find(entry => entry.accountKind === other));
  const same =
    otherTarget &&
    otherTarget.type === input.target.type &&
    (otherTarget.type === "member" || otherTarget.organizationId === (input.target as { organizationId?: string }).organizationId);
  if (same) {
    throw new LinkedInApiError(409, `That account is already used for ${other === "business" ? "Business" : "Personal"}`, "linkedin_in_use");
  }
  const previous = (await bundleRows(workspaceId)).find(entry => entry.accountKind === input.accountKind);
  await assign(workspaceId, input.accountKind, input.target);
  if (previous?.socialAccountId) {
    const stillUsed = (await bundleRows(workspaceId)).some(entry => entry.socialAccountId === previous.socialAccountId);
    if (!stillUsed) await hideAccount(workspaceId, previous.socialAccountId);
  }
  return getLinkedInSettings(workspaceId);
}

/** Forget the member token and every direct LinkedIn bundle (app stays). */
export async function signOutLinkedIn(workspaceId: string): Promise<LinkedInSettings> {
  const row = await appRow(workspaceId);
  await clearBundles(workspaceId);
  if (row) await saveSession(workspaceId, { organizationsEnabled: sessionOf(row).organizationsEnabled ?? false });
  return getLinkedInSettings(workspaceId);
}

/** Network → Accounts disconnect for a direct LinkedIn row. */
export async function disconnectLinkedInAccount(workspaceId: string, accountId: string): Promise<boolean> {
  if (!accountId.startsWith("linkedin-member:") && !accountId.startsWith("linkedin-org:")) return false;
  const rows = (await bundleRows(workspaceId)).filter(entry => entry.socialAccountId === accountId);
  for (const row of rows) await clearBundle(workspaceId, row.accountKind as AccountKind);
  await hideAccount(workspaceId, accountId);
  return true;
}

/** True when the bundle posts to LinkedIn directly (not through Zernio). */
export async function hasDirectLinkedIn(workspaceId: string, accountKind: AccountKind): Promise<boolean> {
  const [bundle] = await db
    .select({ provider: socialProviderCredentials.provider })
    .from(socialProviderCredentials)
    .where(where(workspaceId, LINKEDIN_PROVIDER, accountKind))
    .limit(1);
  return Boolean(bundle);
}

export type LinkedInTargetContext = {
  accountKind: AccountKind;
  /** urn:li:person:… or urn:li:organization:… */
  authorUrn: string;
  token: string;
  account: { id: string; name: string; avatarUrl: string | null };
};

/** The bundle's direct LinkedIn author + token, or null when it uses Zernio. */
export async function linkedInTargetFor(workspaceId: string, accountKind: AccountKind): Promise<LinkedInTargetContext | null> {
  const [bundle] = await db.select().from(socialProviderCredentials).where(where(workspaceId, LINKEDIN_PROVIDER, accountKind)).limit(1);
  if (!bundle) return null;
  const session = sessionOf(await appRow(workspaceId));
  if (!session.accessToken) {
    throw new LinkedInApiError(401, "LinkedIn is signed out. Connect again in Settings → LinkedIn.", "linkedin_signed_out");
  }
  if (session.tokenExpiresAt && Date.parse(session.tokenExpiresAt) < Date.now()) {
    throw new LinkedInApiError(401, "LinkedIn access expired. Connect again in Settings → LinkedIn.", "linkedin_token_expired");
  }
  const [account] = bundle.socialAccountId
    ? await db
        .select()
        .from(socialAccounts)
        .where(and(eq(socialAccounts.workspaceId, workspaceId), inArray(socialAccounts.id, [bundle.socialAccountId])))
        .limit(1)
    : [];
  const name = (bundle.session as { name?: string } | null)?.name ?? "LinkedIn";
  return {
    accountKind,
    authorUrn: bundle.identifier,
    token: session.accessToken,
    account: { id: bundle.socialAccountId ?? bundle.identifier, name: account?.displayName ?? name, avatarUrl: account?.avatarUrl ?? null },
  };
}
