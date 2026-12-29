/**
 * OS-181: cloud-side handlers for forwarded API key admin mutations.
 * OS-214: re-check policies as the real Mac caller (never as implicit owner).
 */

import {
  createApiKeySchema,
  resolveCreateApiKeyFields,
  updateApiKeySchema,
  type ApiKeyScope,
} from "@backsteros/contracts";

import { extractBearerToken, verifyReplicationSecret } from "./core-replication/auth.js";
import {
  inspectCoreKeyAdminSecret,
  KEY_ADMIN_BEARER_MARKER,
  parseKeyAdminAuthHeaders,
  parseKeyAdminScopesHeader,
  verifyKeyAdminRequest,
  type KeyAdminActorKind,
} from "../lib/api-key-admin-forward-auth.js";
import {
  assertMaySetApiKeyContactBinding,
  assertOwnerOrSelfKeyTarget,
  isOwnerShellAuth,
} from "../lib/api-key-cross-key-policy.js";
import { evaluateApiKeySecretAccess } from "../lib/api-key-secret-access.js";
import { assertMayBindOwnerContact } from "../lib/remon-owner-session.js";
import {
  assertScopePatchAllowed,
  assertScopesWithinCaller,
} from "../lib/api-key-scope-subset.js";
import { assertScopeNarrowPreservesKeyType } from "../lib/api-key-scope-type.js";
import { toApiKey } from "../lib/mappers.js";
import { canManageApiKeys } from "../lib/powersync-auth.js";
import type { AuthContext } from "../middleware/auth.js";
import { assertWorkspaceOwner } from "./ops.js";
import * as apiKeyService from "./api-keys.js";
import { getCoreReplicationConfig } from "./core-replication/config.js";

export type ApiKeyAdminCloudHandlerResult = {
  status: number;
  body: unknown;
};

export type KeyAdminForwardActor = {
  userId: string;
  workspaceId: string;
  kind: KeyAdminActorKind;
  apiKeyId: string | null;
  scopes: string[];
  /** Set by `withCallerContact` from this core's row; never from headers. */
  contactId?: string | null;
  apiKeyExpiresAt?: Date | null;
};

function unauthorized(message = "Unauthorized") {
  return {
    status: 401 as const,
    body: { error: message, code: "unauthorized" as const },
  };
}

function forbidden(message = "Forbidden") {
  return {
    status: 403 as const,
    body: { error: message, code: "forbidden" as const },
  };
}

function badRequest(message: string) {
  return {
    status: 400 as const,
    body: { error: message, code: "bad_request" as const },
  };
}

/**
 * Verify key-admin marker Bearer + HMAC. The shared secret never travels;
 * rejects replication-secret bearers and any agent/app API key bearer.
 */
export function authenticateKeyAdminForward(input: {
  authorization: string | undefined;
  method: string;
  path: string;
  bodyText: string;
  headerGet: (name: string) => string | null | undefined;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
}):
  | { ok: true; actor: KeyAdminForwardActor }
  | { ok: false; result: ApiKeyAdminCloudHandlerResult } {
  const env = input.env ?? process.env;
  const config = getCoreReplicationConfig(env);
  if (!config || config.role !== "cloud") {
    return { ok: false, result: { status: 404, body: { error: "Not found", code: "not_found" } } };
  }
  const inspected = inspectCoreKeyAdminSecret(env);
  if (!inspected.ok) {
    const message =
      inspected.reason === "too_short"
        ? "CORE_KEY_ADMIN_SECRET must be at least 32 bytes"
        : inspected.reason === "equals_replication_secret"
          ? "CORE_KEY_ADMIN_SECRET must differ from CORE_REPLICATION_SECRET"
          : "CORE_KEY_ADMIN_SECRET is not configured on cloud";
    return {
      ok: false,
      result: {
        status: 503,
        body: {
          error: message,
          code: "api_key_admin_secret_missing",
        },
      },
    };
  }
  const adminSecret = inspected.secret;
  const token = extractBearerToken(input.authorization);
  if (!token) {
    return { ok: false, result: unauthorized("Missing key-admin credential") };
  }
  if (verifyReplicationSecret(token, config.secret)) {
    return {
      ok: false,
      result: forbidden(
        "Replication secret cannot manage API keys; use CORE_KEY_ADMIN_SECRET HMAC",
      ),
    };
  }
  if (token !== KEY_ADMIN_BEARER_MARKER) {
    return { ok: false, result: unauthorized("Invalid key-admin credential") };
  }

  const headers = parseKeyAdminAuthHeaders({
    ["x-backsteros-key-admin-user-id"]:
      input.headerGet("x-backsteros-key-admin-user-id") ?? undefined,
    ["x-backsteros-key-admin-workspace-id"]:
      input.headerGet("x-backsteros-key-admin-workspace-id") ?? undefined,
    ["x-backsteros-key-admin-actor-kind"]:
      input.headerGet("x-backsteros-key-admin-actor-kind") ?? undefined,
    ["x-backsteros-key-admin-api-key-id"]:
      input.headerGet("x-backsteros-key-admin-api-key-id") ?? undefined,
    ["x-backsteros-key-admin-scopes"]:
      input.headerGet("x-backsteros-key-admin-scopes") ?? undefined,
    ["x-backsteros-key-admin-timestamp"]:
      input.headerGet("x-backsteros-key-admin-timestamp") ?? undefined,
    ["x-backsteros-key-admin-signature"]:
      input.headerGet("x-backsteros-key-admin-signature") ?? undefined,
  });
  if (!headers) {
    return { ok: false, result: unauthorized("Missing key-admin signature headers") };
  }
  const verified = verifyKeyAdminRequest({
    secret: adminSecret,
    method: input.method,
    path: input.path,
    body: input.bodyText,
    headers,
    nowMs: input.nowMs,
  });
  if (!verified.ok) {
    return { ok: false, result: unauthorized(`key-admin auth failed: ${verified.reason}`) };
  }
  return {
    ok: true,
    actor: {
      userId: headers.userId,
      workspaceId: headers.workspaceId,
      kind: headers.actorKind,
      apiKeyId: headers.apiKeyId || null,
      scopes: parseKeyAdminScopesHeader(headers.scopes),
    },
  };
}

async function requireForwardCaller(
  actor: KeyAdminForwardActor,
): Promise<ApiKeyAdminCloudHandlerResult | null> {
  if (actor.kind === "local_shell") {
    const ok = await assertWorkspaceOwner(actor.workspaceId, actor.userId, null);
    if (!ok) {
      return forbidden("Only the workspace owner may manage API keys via cloud forward");
    }
    return null;
  }
  if (actor.kind === "api_key" && actor.apiKeyId && actor.userId) {
    // Signed Mac caller identity — do not upgrade to owner shell.
    return null;
  }
  return forbidden(
    "API key admin forward requires owner shell or a signed API-key caller",
  );
}

function serviceActor(actor: KeyAdminForwardActor): {
  userId: string;
  kind: "local_shell" | "api_key";
  apiKeyId: string | null;
  address: null;
} {
  return {
    userId: actor.userId,
    kind: actor.kind,
    apiKeyId: actor.apiKeyId,
    address: null,
  };
}

function policyAuth(actor: KeyAdminForwardActor) {
  return {
    kind: actor.kind,
    apiKeyId: actor.apiKeyId,
    // Resolved from this core's own row; undefined (unknown) fails closed.
    contactId: actor.contactId,
    apiKeyExpiresAt: actor.apiKeyExpiresAt,
    scopes: actor.scopes as ApiKeyScope[],
    workspaceId: actor.workspaceId,
    userId: actor.userId,
  };
}

/**
 * The signed headers carry the caller's key id but not its contact. Look the
 * calling key up here so Access-key powers only apply to a live, unbound key
 * this core knows about.
 */
async function withCallerContact(
  actor: KeyAdminForwardActor,
): Promise<KeyAdminForwardActor> {
  if (actor.kind !== "api_key" || !actor.apiKeyId) return actor;
  const row = await apiKeyService.getActiveApiKeyAdminRow(
    actor.workspaceId,
    actor.apiKeyId,
  );
  // A missing / revoked / expired-unknown row leaves both undefined → fail closed.
  return row
    ? { ...actor, contactId: row.contactId, apiKeyExpiresAt: row.expiresAt }
    : { ...actor, contactId: undefined, apiKeyExpiresAt: undefined };
}

function policyError(error: unknown): ApiKeyAdminCloudHandlerResult | null {
  if (!(error instanceof Error)) return null;
  if (
    error.message === "OWNER_CONTACT_BIND_FORBIDDEN" ||
    error.message.startsWith("CROSS_KEY_FORBIDDEN") ||
    error.message.startsWith("CONTACT_BIND_FORBIDDEN") ||
    error.message.startsWith("SCOPE_ESCALATION") ||
    error.message.startsWith("SCOPE_WIDEN_FORBIDDEN") ||
    error.message.startsWith("SCOPE_TYPE_CHANGE_FORBIDDEN")
  ) {
    return forbidden(error.message);
  }
  return null;
}

/**
 * When each active key was last used on cloud. Usage is recorded per core, so
 * local-core reads this to show a key's latest use on either one.
 */
export async function handleCloudApiKeyLastUsed(input: {
  actor: KeyAdminForwardActor;
}): Promise<ApiKeyAdminCloudHandlerResult> {
  const denied = await requireForwardCaller(input.actor);
  if (denied) return denied;
  const actor = await withCallerContact(input.actor);
  if (actor.kind === "api_key") {
    // Same bar as listing keys. An unknown contact means no live key here.
    const allowed =
      actor.contactId !== undefined &&
      canManageApiKeys(policyAuth(actor) as AuthContext, {
        contactIsWorkspaceOwner: actor.contactId
          ? await apiKeyService.apiKeyContactIsWorkspaceOwner(
              policyAuth(actor) as AuthContext,
            )
          : false,
      });
    if (!allowed) return forbidden("This key may not list API keys");
  }
  const rows = await apiKeyService.listApiKeys(actor.workspaceId);
  return {
    status: 200,
    body: {
      lastUsed: rows.flatMap((row) =>
        row.lastUsedAt
          ? [
              {
                id: row.id,
                lastUsedAt: row.lastUsedAt.toISOString(),
                lastUsedAddress: row.lastUsedAddress,
              },
            ]
          : [],
      ),
    },
  };
}

export async function handleCloudApiKeyCreate(input: {
  actor: KeyAdminForwardActor;
  json: unknown;
}): Promise<ApiKeyAdminCloudHandlerResult> {
  const denied = await requireForwardCaller(input.actor);
  if (denied) return denied;
  input = { ...input, actor: await withCallerContact(input.actor) };
  const parsed = createApiKeySchema.safeParse(input.json);
  if (!parsed.success) {
    return badRequest(parsed.error.issues[0]?.message ?? "Invalid body");
  }
  try {
    const createContactId =
      parsed.data.kind === "agent" ? (parsed.data.contactId ?? null) : null;
    assertMaySetApiKeyContactBinding({
      auth: policyAuth(input.actor),
      contactId: createContactId,
    });
    await assertMayBindOwnerContact({
      auth: policyAuth(input.actor),
      contactId: createContactId,
    });
    const resolved = resolveCreateApiKeyFields({
      kind: parsed.data.kind,
      contactId:
        parsed.data.kind === "agent" ? (parsed.data.contactId ?? null) : null,
      scopes: parsed.data.scopes,
    });
    assertScopesWithinCaller({
      auth: policyAuth(input.actor),
      requestedScopes: resolved.scopes,
    });
    const { row, secret } = await apiKeyService.createApiKey(
      input.actor.workspaceId,
      input.actor.userId,
      parsed.data,
      serviceActor(input.actor),
    );
    return {
      status: 201,
      body: { apiKey: toApiKey(row), secret },
    };
  } catch (error) {
    const gated = policyError(error);
    if (gated) return gated;
    return mapApiKeyServiceError(error);
  }
}

export async function handleCloudApiKeyUpdate(input: {
  actor: KeyAdminForwardActor;
  keyId: string;
  json: unknown;
}): Promise<ApiKeyAdminCloudHandlerResult> {
  const denied = await requireForwardCaller(input.actor);
  if (denied) return denied;
  input = { ...input, actor: await withCallerContact(input.actor) };
  const parsed = updateApiKeySchema.safeParse(input.json);
  if (!parsed.success) {
    return badRequest(parsed.error.issues[0]?.message ?? "Invalid body");
  }
  try {
    assertOwnerOrSelfKeyTarget({
      auth: policyAuth(input.actor),
      targetKeyId: input.keyId,
    });
    if ("contactId" in parsed.data) {
      assertMaySetApiKeyContactBinding({
        auth: policyAuth(input.actor),
        contactId: parsed.data.contactId ?? null,
      });
      await assertMayBindOwnerContact({
        auth: policyAuth(input.actor),
        contactId: parsed.data.contactId ?? null,
      });
    }
    if (parsed.data.scopes !== undefined) {
      const existing = await apiKeyService.getActiveApiKeyAdminRow(
        input.actor.workspaceId,
        input.keyId,
      );
      if (!existing) {
        return { status: 404, body: { error: "API key not found", code: "not_found" } };
      }
      assertScopePatchAllowed({
        auth: policyAuth(input.actor),
        existingScopes: existing.scopes,
        nextScopes: parsed.data.scopes,
      });
      assertScopeNarrowPreservesKeyType({
        contactId: existing.contactId,
        existingScopes: existing.scopes,
        nextScopes: parsed.data.scopes,
      });
    }
    const row = await apiKeyService.updateApiKey(
      input.actor.workspaceId,
      input.keyId,
      parsed.data,
      serviceActor(input.actor),
    );
    if (!row) {
      return { status: 404, body: { error: "API key not found", code: "not_found" } };
    }
    return { status: 200, body: toApiKey(row) };
  } catch (error) {
    const gated = policyError(error);
    if (gated) return gated;
    return mapApiKeyServiceError(error);
  }
}

export async function handleCloudApiKeyRotate(input: {
  actor: KeyAdminForwardActor;
  keyId: string;
}): Promise<ApiKeyAdminCloudHandlerResult> {
  const denied = await requireForwardCaller(input.actor);
  if (denied) return denied;
  input = { ...input, actor: await withCallerContact(input.actor) };
  try {
    assertOwnerOrSelfKeyTarget({
      auth: policyAuth(input.actor),
      targetKeyId: input.keyId,
    });
    const target = await apiKeyService.getApiKeySecretAccessTarget(
      input.actor.workspaceId,
      input.keyId,
    );
    if (!target) {
      return { status: 404, body: { error: "API key not found", code: "not_found" } };
    }
    const decision = evaluateApiKeySecretAccess(policyAuth(input.actor), target);
    if (!decision.allowed) {
      return forbidden(decision.reason);
    }
    const rotated = await apiKeyService.rotateApiKey(
      input.actor.workspaceId,
      input.keyId,
      serviceActor(input.actor),
    );
    if (!rotated) {
      return { status: 404, body: { error: "API key not found", code: "not_found" } };
    }
    return {
      status: 200,
      body: { apiKey: toApiKey(rotated.row), secret: rotated.secret },
    };
  } catch (error) {
    const gated = policyError(error);
    if (gated) return gated;
    return mapApiKeyServiceError(error);
  }
}

export async function handleCloudApiKeyRevoke(input: {
  actor: KeyAdminForwardActor;
  keyId: string;
}): Promise<ApiKeyAdminCloudHandlerResult> {
  const denied = await requireForwardCaller(input.actor);
  if (denied) return denied;
  input = { ...input, actor: await withCallerContact(input.actor) };
  try {
    assertOwnerOrSelfKeyTarget({
      auth: policyAuth(input.actor),
      targetKeyId: input.keyId,
    });
    // Self-revoke is allowed for Access keys; owner shell may revoke any.
    if (!isOwnerShellAuth(input.actor) && input.actor.apiKeyId === input.keyId) {
      // ok
    }
    const row = await apiKeyService.revokeApiKey(
      input.actor.workspaceId,
      input.keyId,
      serviceActor(input.actor),
    );
    if (!row) {
      return { status: 404, body: { error: "API key not found", code: "not_found" } };
    }
    return { status: 200, body: toApiKey(row) };
  } catch (error) {
    const gated = policyError(error);
    if (gated) return gated;
    return mapApiKeyServiceError(error);
  }
}

function mapApiKeyServiceError(error: unknown): ApiKeyAdminCloudHandlerResult {
  if (!(error instanceof Error)) {
    return { status: 500, body: { error: "Internal error", code: "internal" } };
  }
  if (error.message === "CONTACT_NOT_FOUND") {
    return { status: 404, body: { error: "Contact not found", code: "not_found" } };
  }
  if (error.message === "PROJECT_NOT_FOUND") {
    return { status: 404, body: { error: "Project not found", code: "not_found" } };
  }
  if (error.message === "PROJECT_KEY_ONLY") {
    return badRequest("Only Applications keys can belong to a project");
  }
  if (error.message === "AGENT_CONTACT_REQUIRED") {
    return badRequest("Agent keys require a contact");
  }
  if (error.message === "AGENT_SCOPES_REQUIRED") {
    return badRequest(
      "Agent keys need at least one non-door scope (settings:write is not allowed)",
    );
  }
  if (error.message === "ACCESS_SCOPES_REQUIRED") {
    return badRequest("Access keys require at least one non-door scope");
  }
  if (error.message === "ACCESS_SCOPES_INVALID") {
    return badRequest(
      "Access keys cannot include Applications marker or door-only scopes (tv, carddav)",
    );
  }
  if (error.message === "APPLICATIONS_SCOPES_REQUIRED") {
    return badRequest("Applications keys require at least one data scope");
  }
  if (error.message === "APPLICATIONS_SCOPES_INVALID") {
    return badRequest(
      "Applications keys cannot include settings, portal, or door-only scopes (tv, carddav)",
    );
  }
  if (
    error.message === "INVALID_EXPIRES_AT" ||
    error.message === "EXPIRES_AT_IN_PAST" ||
    error.message === "EXPIRES_AT_BEYOND_ACTOR"
  ) {
    return badRequest("Invalid expiresAt");
  }
  if (error.message === "API_KEY_EXPIRED") {
    return badRequest("Cannot rotate an expired key; extend or clear expiresAt first");
  }
  if (error.message === "CONTACT_CLEAR_FORBIDDEN") {
    return badRequest("Cannot clear contact on an API key");
  }
  return { status: 500, body: { error: error.message, code: "internal" } };
}
