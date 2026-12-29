/**
 * API key management routes (OS-73 split from routes.ts).
 */
import type { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import {
  createApiKeySchema,
  listApiKeyAuditLogsQuerySchema,
  listApiKeyRequestLogsQuerySchema,
  resolveCreateApiKeyFields,
  updateApiKeySchema,
  type ApiKeyAuditLog,
  type ApiKeyRequestLog,
} from "@backsteros/contracts";

import { rejectNonOwnerShellForCloudForward } from "../lib/api-key-admin-actor.js";
import {
  API_KEY_CLOUD_UNAVAILABLE_MESSAGE,
  ApiKeyAdminCloudForwardError,
  forwardApiKeyAdminToCloud,
  shouldForwardApiKeyAdminToCloud,
} from "../lib/api-key-admin-cloud-forward.js";
import {
  CLOUD_API_KEY_LAST_USED_PATH,
  cloudApiKeyAdminPath,
  type KeyAdminActorKind,
} from "../lib/api-key-admin-forward-auth.js";
import {
  assertMaySetApiKeyContactBinding,
  assertOwnerOrSelfKeyTarget,
} from "../lib/api-key-cross-key-policy.js";
import { mergeLastUsed, parseCloudLastUsed } from "../lib/api-key-last-used-merge.js";
import { evaluateApiKeySecretAccess } from "../lib/api-key-secret-access.js";
import {
  assertScopePatchAllowed,
  assertScopesWithinCaller,
} from "../lib/api-key-scope-subset.js";
import { assertScopeNarrowPreservesKeyType } from "../lib/api-key-scope-type.js";
import { appendOpsLog } from "../lib/ops-log-buffer.js";
import { toApiKey } from "../lib/mappers.js";
import { requestClientAddress } from "../lib/request-address.js";
import type { AuthContext } from "../middleware/auth.js";
import { canManageApiKeys } from "../lib/powersync-auth.js";
import {
  assertMayBindOwnerContact,
  assertMayMutateRemonSessionKey,
} from "../lib/remon-owner-session.js";
import { mirrorCloudMintedApiKeyLocally } from "../services/api-key-admin-local-mirror.js";
import * as apiKeyService from "../services/api-keys.js";
import type { DbApiKeyAuditLog, DbApiKeyRequestLog } from "../db/schema.js";
import {
  forbidden,
  getAuth,
  notFound,
  unauthorized,
} from "./route-helpers.js";

function badRequest(message: string) {
  return { error: message, code: "bad_request" as const };
}

/** The list must stay quick when cloud is unreachable. */
const CLOUD_LAST_USED_TIMEOUT_MS = 2_000;

const MAC_ONLY_MIGRATE_FIRST = {
  error:
    "This API key exists only on this Mac. Migrate it to the cloud first (migrate-mac-only-api-keys), then edit or rotate.",
  code: "api_key_mac_only_migrate_first" as const,
};

type CloudMintedShape = {
  id: string;
  workspaceId?: string;
  userId?: string | null;
  name: string;
  prefix?: string;
  scopes: string[];
  contactId?: string | null;
  projectId?: string | null;
  expiresAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  revokedAt?: string | null;
};

function toApiKeyAuditLog(row: DbApiKeyAuditLog): ApiKeyAuditLog {
  return {
    id: row.id,
    apiKeyId: row.apiKeyId,
    apiKeyName: row.apiKeyName,
    action: row.action as ApiKeyAuditLog["action"],
    actorUserId: row.actorUserId,
    actorKind: row.actorKind,
    actorApiKeyId: row.actorApiKeyId,
    address: row.address,
    createdAt: row.createdAt.toISOString(),
  };
}

function toApiKeyRequestLog(row: DbApiKeyRequestLog): ApiKeyRequestLog {
  return {
    id: row.id,
    apiKeyId: row.apiKeyId,
    apiKeyName: row.apiKeyName,
    method: row.method,
    path: row.path,
    status: row.status,
    address: row.address,
    createdAt: row.createdAt.toISOString(),
  };
}

function actorFromAuth(auth: AuthContext, address: string | null) {
  return {
    userId: auth.userId,
    kind: auth.kind,
    apiKeyId: auth.apiKeyId,
    address,
  };
}

function remonOwnerGateBody(
  error: unknown,
): { error: string; code: "forbidden" } | null {
  if (!(error instanceof Error)) return null;
  if (error.message === "OWNER_CONTACT_BIND_FORBIDDEN") {
    return {
      error: "Only Remon can bind a key to his own contact",
      code: "forbidden",
    };
  }
  if (error.message === "REMON_SESSION_KEY_FORBIDDEN") {
    return {
      error: "Only Remon can change his device/session keys",
      code: "forbidden",
    };
  }
  if (error.message.startsWith("CONTACT_BIND_FORBIDDEN")) {
    return {
      error:
        "Only the owner session may set or change an API key's contact binding",
      code: "forbidden",
    };
  }
  if (error.message.startsWith("CROSS_KEY_FORBIDDEN")) {
    return {
      error:
        "API keys can only manage their own key; owner session required for other keys",
      code: "forbidden",
    };
  }
  return null;
}

function scopeEscalationBody(
  error: unknown,
): { error: string; code: "forbidden" } | null {
  if (!(error instanceof Error)) return null;
  if (
    error.message.startsWith("SCOPE_ESCALATION") ||
    error.message.startsWith("SCOPE_WIDEN_FORBIDDEN") ||
    error.message.startsWith("SCOPE_TYPE_CHANGE_FORBIDDEN")
  ) {
    return { error: error.message, code: "forbidden" };
  }
  return null;
}

function forwardActorKind(auth: AuthContext): KeyAdminActorKind {
  return auth.kind === "api_key" ? "api_key" : "local_shell";
}

function assertCreateScopesWithinCaller(
  auth: AuthContext,
  createBody: {
    kind: Parameters<typeof resolveCreateApiKeyFields>[0]["kind"];
    contactId?: string | null;
    scopes: string[];
  },
): void {
  const resolved = resolveCreateApiKeyFields({
    kind: createBody.kind,
    contactId:
      createBody.kind === "agent" ? (createBody.contactId ?? null) : null,
    scopes: createBody.scopes,
  });
  assertScopesWithinCaller({
    auth,
    requestedScopes: resolved.scopes,
  });
}

export function registerApiKeyRoutes(app: Hono) {
  async function authCanManageApiKeys(auth: AuthContext): Promise<boolean> {
    const contactIsWorkspaceOwner =
      auth.kind === "api_key" && Boolean(auth.contactId)
        ? await apiKeyService.apiKeyContactIsWorkspaceOwner(auth)
        : false;
    return canManageApiKeys(auth, { contactIsWorkspaceOwner });
  }

  /**
   * OS-181: on hybrid local-core, mutate keys on cloud. Agent persona keys
   * cannot drive the forward; owner local-shell and owner Access keys can.
   * Dynamic Island pair stays on its own local route.
   */
  async function forwardMutationOrFail(input: {
    auth: AuthContext;
    method: "POST" | "PATCH";
    path: string;
    body: unknown;
  }): Promise<
    | { kind: "error"; status: number; body: Record<string, unknown> }
    | { kind: "ok"; status: number; body: unknown }
  > {
    const denied = rejectNonOwnerShellForCloudForward(input.auth);
    if (denied) {
      return { kind: "error", status: denied.status, body: denied.body };
    }
    try {
      const result = await forwardApiKeyAdminToCloud({
        method: input.method,
        path: input.path,
        userId: input.auth.userId!,
        workspaceId: input.auth.workspaceId,
        actorKind: forwardActorKind(input.auth),
        apiKeyId: input.auth.apiKeyId,
        scopes: input.auth.scopes,
        body: input.body,
      });
      if (result.status >= 400) {
        const errBody =
          result.body && typeof result.body === "object"
            ? (result.body as Record<string, unknown>)
            : { error: `Cloud returned HTTP ${result.status}`, code: "bad_request" };
        return { kind: "error", status: result.status, body: errBody };
      }
      return { kind: "ok", status: result.status, body: result.body };
    } catch (error) {
      if (error instanceof ApiKeyAdminCloudForwardError) {
        return {
          kind: "error",
          status: error.status,
          body: { error: error.message, code: error.code },
        };
      }
      return {
        kind: "error",
        status: 503,
        body: {
          error: API_KEY_CLOUD_UNAVAILABLE_MESSAGE,
          code: "api_key_cloud_unavailable",
        },
      };
    }
  }

  /**
   * Persist cloud-minted material locally using the shell workspace/user —
   * toApiKey omits workspaceId, so never trust the wire shape alone.
   */
  async function mirrorCloudResponseLocally(
    auth: AuthContext,
    payload: { apiKey?: CloudMintedShape; secret?: string },
  ): Promise<string | undefined> {
    if (
      !payload?.apiKey?.id ||
      typeof payload.secret !== "string" ||
      !payload.secret
    ) {
      return undefined;
    }
    try {
      await mirrorCloudMintedApiKeyLocally({
        apiKey: {
          id: payload.apiKey.id,
          workspaceId: auth.workspaceId,
          userId: auth.userId ?? payload.apiKey.userId ?? null,
          name: payload.apiKey.name,
          prefix: payload.apiKey.prefix,
          scopes: payload.apiKey.scopes,
          contactId: payload.apiKey.contactId,
          projectId: payload.apiKey.projectId,
          expiresAt: payload.apiKey.expiresAt,
          createdAt: payload.apiKey.createdAt,
          updatedAt: payload.apiKey.updatedAt,
          revokedAt: payload.apiKey.revokedAt,
        },
        secret: payload.secret,
      });
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[api-key-admin] local mirror failed for ${payload.apiKey.id}: ${message}`,
      );
      appendOpsLog(
        "warn",
        "api-key local mirror failed",
        payload.apiKey.id,
      );
      return "Key saved on cloud but the local mirror failed; it will appear after sync.";
    }
  }

  /**
   * Fail closed BEFORE lookup/forward: API keys may only reveal/rotate self.
   * Then apply agent/payment/session rules when the row exists locally.
   */
  async function denyApiKeySecretAccess(
    auth: AuthContext,
    keyId: string,
  ): Promise<{
    status: 403;
    body: { error: string; code: "forbidden" };
  } | null> {
    try {
      assertOwnerOrSelfKeyTarget({ auth, targetKeyId: keyId });
    } catch (error) {
      const gate = remonOwnerGateBody(error);
      if (gate) return { status: 403, body: gate };
      throw error;
    }
    const target = await apiKeyService.getApiKeySecretAccessTarget(
      auth.workspaceId,
      keyId,
    );
    if (!target) return null;
    const decision = evaluateApiKeySecretAccess(auth, target);
    if (decision.allowed) return null;
    return {
      status: 403,
      body: { error: decision.reason, code: "forbidden" },
    };
  }

  /** Cloud's last-used times on local-core; empty when cloud can't answer. */
  async function cloudLastUsed(auth: AuthContext) {
    if (
      !shouldForwardApiKeyAdminToCloud() ||
      rejectNonOwnerShellForCloudForward(auth)
    ) {
      return parseCloudLastUsed(null);
    }
    try {
      const result = await forwardApiKeyAdminToCloud({
        method: "POST",
        path: CLOUD_API_KEY_LAST_USED_PATH,
        userId: auth.userId!,
        workspaceId: auth.workspaceId,
        actorKind: forwardActorKind(auth),
        apiKeyId: auth.apiKeyId,
        scopes: auth.scopes,
        body: {},
        timeoutMs: CLOUD_LAST_USED_TIMEOUT_MS,
      });
      return parseCloudLastUsed(result.status === 200 ? result.body : null);
    } catch {
      return parseCloudLastUsed(null);
    }
  }

  app.get("/api/v1/api-keys", async (c) => {
    const auth = getAuth(c);
    if (!(await authCanManageApiKeys(auth))) {
      return c.json(
        auth.kind === "api_key" ? forbidden() : unauthorized(),
        auth.kind === "api_key" ? 403 : 401,
      );
    }

    const rows = await apiKeyService.listApiKeys(auth.workspaceId);
    const keys = rows.map(toApiKey);
    return c.json({ apiKeys: mergeLastUsed(keys, await cloudLastUsed(auth)) });
  });

  app.get(
    "/api/v1/api-keys/audit-logs",
    zValidator("query", listApiKeyAuditLogsQuerySchema),
    async (c) => {
      const auth = getAuth(c);
      if (!(await authCanManageApiKeys(auth))) {
        return c.json(
          auth.kind === "api_key" ? forbidden() : unauthorized(),
          auth.kind === "api_key" ? 403 : 401,
        );
      }

      const { limit, apiKeyId } = c.req.valid("query");
      const rows = await apiKeyService.listApiKeyAuditLogs(auth.workspaceId, {
        limit,
        apiKeyId,
      });
      return c.json({ auditLogs: rows.map(toApiKeyAuditLog) });
    },
  );

  app.get(
    "/api/v1/api-keys/request-logs",
    zValidator("query", listApiKeyRequestLogsQuerySchema),
    async (c) => {
      const auth = getAuth(c);
      if (!(await authCanManageApiKeys(auth))) {
        return c.json(
          auth.kind === "api_key" ? forbidden() : unauthorized(),
          auth.kind === "api_key" ? 403 : 401,
        );
      }

      const { limit, apiKeyId } = c.req.valid("query");
      const rows = await apiKeyService.listApiKeyRequestLogs(auth.workspaceId, {
        limit,
        apiKeyId,
      });
      return c.json({ requestLogs: rows.map(toApiKeyRequestLog) });
    },
  );

  app.post(
    "/api/v1/api-keys",
    zValidator("json", createApiKeySchema),
    async (c) => {
      const auth = getAuth(c);
      if (!(await authCanManageApiKeys(auth))) {
        return c.json(
          auth.kind === "api_key" ? forbidden() : unauthorized(),
          auth.kind === "api_key" ? 403 : 401,
        );
      }

      const createBody = c.req.valid("json");
      try {
        const createContactId =
          createBody.kind === "agent" ? (createBody.contactId ?? null) : null;
        assertMaySetApiKeyContactBinding({ auth, contactId: createContactId });
        await assertMayBindOwnerContact({ auth, contactId: createContactId });
        assertCreateScopesWithinCaller(auth, createBody);
      } catch (error) {
        const ownerGate = remonOwnerGateBody(error);
        if (ownerGate) return c.json(ownerGate, 403);
        const scopeGate = scopeEscalationBody(error);
        if (scopeGate) return c.json(scopeGate, 403);
        if (error instanceof Error && error.message === "AGENT_CONTACT_REQUIRED") {
          return c.json(badRequest("Agent keys require a contact"), 400);
        }
        if (error instanceof Error && error.message === "AGENT_SCOPES_REQUIRED") {
          return c.json(
            badRequest(
              "Agent keys need at least one non-door scope (settings:write is not allowed)",
            ),
            400,
          );
        }
        if (
          error instanceof Error &&
          (error.message === "ACCESS_SCOPES_REQUIRED" ||
            error.message === "ACCESS_SCOPES_INVALID")
        ) {
          return c.json(
            badRequest(
              error.message === "ACCESS_SCOPES_INVALID"
                ? "Access keys cannot include Applications marker or door-only scopes (tv, carddav)"
                : "Access keys require at least one non-door scope",
            ),
            400,
          );
        }
        if (
          error instanceof Error &&
          (error.message === "APPLICATIONS_SCOPES_REQUIRED" ||
            error.message === "APPLICATIONS_SCOPES_INVALID")
        ) {
          return c.json(
            badRequest(
              error.message === "APPLICATIONS_SCOPES_INVALID"
                ? "Applications keys cannot include settings, portal, or door-only scopes (tv, carddav)"
                : "Applications keys require at least one data scope",
            ),
            400,
          );
        }
        throw error;
      }

      if (shouldForwardApiKeyAdminToCloud()) {
        const forwarded = await forwardMutationOrFail({
          auth,
          method: "POST",
          path: "/internal/core-replication/api-keys",
          body: createBody,
        });
        if (forwarded.kind === "error") {
          return c.json(forwarded.body, forwarded.status as 400);
        }
        const payload = forwarded.body as {
          apiKey?: CloudMintedShape;
          secret?: string;
        };
        const mirrorWarning = await mirrorCloudResponseLocally(auth, payload);
        const body =
          mirrorWarning && payload && typeof payload === "object"
            ? { ...payload, localMirrorWarning: mirrorWarning }
            : forwarded.body;
        return c.json(body, forwarded.status as 201);
      }

      try {
        const { row, secret } = await apiKeyService.createApiKey(
          auth.workspaceId,
          auth.userId!,
          createBody,
          actorFromAuth(auth, requestClientAddress(c)),
        );
        const { notifyPeerOfEntityWrite } = await import(
          "../services/core-replication/nudge.js"
        );
        notifyPeerOfEntityWrite({
          workspaceId: auth.workspaceId,
          reason: "api_key",
          entity: "api_key",
          entityId: row.id,
          operation: "upsert",
        });
        return c.json({ apiKey: toApiKey(row), secret }, 201);
      } catch (error) {
        const ownerGate = remonOwnerGateBody(error);
        if (ownerGate) return c.json(ownerGate, 403);
        const scopeGate = scopeEscalationBody(error);
        if (scopeGate) return c.json(scopeGate, 403);
        if (error instanceof Error && error.message === "CONTACT_NOT_FOUND") {
          return c.json(notFound("Contact"), 404);
        }
        if (error instanceof Error && error.message === "PROJECT_NOT_FOUND") {
          return c.json(notFound("Project"), 404);
        }
        if (error instanceof Error && error.message === "AGENT_CONTACT_REQUIRED") {
          return c.json(badRequest("Agent keys require a contact"), 400);
        }
        if (error instanceof Error && error.message === "AGENT_SCOPES_REQUIRED") {
          return c.json(
            badRequest(
              "Agent keys need at least one non-door scope (settings:write is not allowed)",
            ),
            400,
          );
        }
        if (
          error instanceof Error &&
          (error.message === "ACCESS_SCOPES_REQUIRED" ||
            error.message === "ACCESS_SCOPES_INVALID")
        ) {
          return c.json(
            badRequest(
              error.message === "ACCESS_SCOPES_INVALID"
                ? "Access keys cannot include Applications marker or door-only scopes (tv, carddav)"
                : "Access keys require at least one non-door scope",
            ),
            400,
          );
        }
        if (
          error instanceof Error &&
          (error.message === "APPLICATIONS_SCOPES_REQUIRED" ||
            error.message === "APPLICATIONS_SCOPES_INVALID")
        ) {
          return c.json(
            badRequest(
              error.message === "APPLICATIONS_SCOPES_INVALID"
                ? "Applications keys cannot include settings, portal, or door-only scopes (tv, carddav)"
                : "Applications keys require at least one data scope",
            ),
            400,
          );
        }
        if (
          error instanceof Error &&
          (error.message === "INVALID_EXPIRES_AT" ||
            error.message === "EXPIRES_AT_IN_PAST" ||
            error.message === "EXPIRES_AT_BEYOND_ACTOR")
        ) {
          return c.json(
            badRequest(
              error.message === "EXPIRES_AT_BEYOND_ACTOR"
                ? "expiresAt cannot outlive the acting API key"
                : "Invalid expiresAt",
            ),
            400,
          );
        }
        throw error;
      }
    },
  );

  app.patch(
    "/api/v1/api-keys/:id",
    zValidator("json", updateApiKeySchema),
    async (c) => {
      const auth = getAuth(c);
      if (!(await authCanManageApiKeys(auth))) {
        return c.json(
          auth.kind === "api_key" ? forbidden() : unauthorized(),
          auth.kind === "api_key" ? 403 : 401,
        );
      }

      const keyId = c.req.param("id");
      const body = c.req.valid("json");
      try {
        // Fail closed before lookup/forward: API keys may only PATCH themselves.
        assertOwnerOrSelfKeyTarget({ auth, targetKeyId: keyId });
        await assertMayMutateRemonSessionKey({ auth, apiKeyId: keyId });
        if ("contactId" in body) {
          assertMaySetApiKeyContactBinding({
            auth,
            contactId: body.contactId ?? null,
          });
          await assertMayBindOwnerContact({
            auth,
            contactId: body.contactId ?? null,
          });
        }
        if (body.scopes !== undefined) {
          const existing = await apiKeyService.getActiveApiKeyAdminRow(
            auth.workspaceId,
            keyId,
          );
          if (existing) {
            assertScopePatchAllowed({
              auth,
              existingScopes: existing.scopes,
              nextScopes: body.scopes,
            });
            assertScopeNarrowPreservesKeyType({
              contactId: existing.contactId,
              existingScopes: existing.scopes,
              nextScopes: body.scopes,
            });
          } else {
            // Unknown locally: still refuse escalation; owner may forward.
            // Cross-key API callers already refused above.
            assertScopesWithinCaller({
              auth,
              requestedScopes: body.scopes,
            });
            if (!shouldForwardApiKeyAdminToCloud()) {
              return c.json(notFound("API key"), 404);
            }
          }
        }
      } catch (error) {
        const ownerGate = remonOwnerGateBody(error);
        if (ownerGate) return c.json(ownerGate, 403);
        const scopeGate = scopeEscalationBody(error);
        if (scopeGate) return c.json(scopeGate, 403);
        throw error;
      }

      if (shouldForwardApiKeyAdminToCloud()) {
        const forwarded = await forwardMutationOrFail({
          auth,
          method: "PATCH",
          path: cloudApiKeyAdminPath(keyId),
          body,
        });
        if (forwarded.kind === "error") {
          if (forwarded.status === 404) {
            const local = await apiKeyService.getApiKeySecretAccessTarget(
              auth.workspaceId,
              keyId,
            );
            if (local) {
              return c.json(MAC_ONLY_MIGRATE_FIRST, 409);
            }
          }
          return c.json(forwarded.body, forwarded.status as 400);
        }
        return c.json(forwarded.body, forwarded.status as 200);
      }

      try {
        const row = await apiKeyService.updateApiKey(
          auth.workspaceId,
          keyId,
          body,
          actorFromAuth(auth, requestClientAddress(c)),
        );
        if (!row) {
          return c.json(notFound("API key"), 404);
        }
        const { notifyPeerOfEntityWrite } = await import(
          "../services/core-replication/nudge.js"
        );
        notifyPeerOfEntityWrite({
          workspaceId: auth.workspaceId,
          reason: "api_key",
          entity: "api_key",
          entityId: row.id,
          operation: "upsert",
        });
        return c.json(toApiKey(row));
      } catch (error) {
        const ownerGate = remonOwnerGateBody(error);
        if (ownerGate) return c.json(ownerGate, 403);
        const scopeGate = scopeEscalationBody(error);
        if (scopeGate) return c.json(scopeGate, 403);
        if (error instanceof Error && error.message === "CONTACT_NOT_FOUND") {
          return c.json(notFound("Contact"), 404);
        }
        if (error instanceof Error && error.message === "PROJECT_NOT_FOUND") {
          return c.json(notFound("Project"), 404);
        }
        if (error instanceof Error && error.message === "PROJECT_KEY_ONLY") {
          return c.json(
            badRequest("Only Applications keys can belong to a project"),
            400,
          );
        }
        if (error instanceof Error && error.message === "CONTACT_CLEAR_FORBIDDEN") {
          return c.json(
            badRequest(
              "Cannot clear contact on an API key; create an Access key instead",
            ),
            400,
          );
        }
        if (
          error instanceof Error &&
          (error.message === "INVALID_EXPIRES_AT" ||
            error.message === "EXPIRES_AT_IN_PAST" ||
            error.message === "EXPIRES_AT_BEYOND_ACTOR")
        ) {
          return c.json(
            badRequest(
              error.message === "EXPIRES_AT_BEYOND_ACTOR"
                ? "expiresAt cannot outlive the acting API key"
                : "Invalid expiresAt",
            ),
            400,
          );
        }
        throw error;
      }
    },
  );

  app.get("/api/v1/api-keys/:id/secret", async (c) => {
    const auth = getAuth(c);
    if (!(await authCanManageApiKeys(auth))) {
      return c.json(
        auth.kind === "api_key" ? forbidden() : unauthorized(),
        auth.kind === "api_key" ? 403 : 401,
      );
    }

    const denied = await denyApiKeySecretAccess(auth, c.req.param("id"));
    if (denied) return c.json(denied.body, denied.status);

    const secret = await apiKeyService.revealApiKeySecret(
      auth.workspaceId,
      c.req.param("id"),
    );
    if (!secret) {
      return c.json(notFound("API key secret"), 404);
    }
    return c.json({ secret });
  });

  app.post("/api/v1/api-keys/:id/rotate", async (c) => {
    const auth = getAuth(c);
    if (!(await authCanManageApiKeys(auth))) {
      return c.json(
        auth.kind === "api_key" ? forbidden() : unauthorized(),
        auth.kind === "api_key" ? 403 : 401,
      );
    }

    const keyId = c.req.param("id");
    try {
      await assertMayMutateRemonSessionKey({ auth, apiKeyId: keyId });
    } catch (error) {
      const ownerGate = remonOwnerGateBody(error);
      if (ownerGate) return c.json(ownerGate, 403);
      throw error;
    }

    const denied = await denyApiKeySecretAccess(auth, keyId);
    if (denied) return c.json(denied.body, denied.status);

    if (shouldForwardApiKeyAdminToCloud()) {
      const forwarded = await forwardMutationOrFail({
        auth,
        method: "POST",
        path: cloudApiKeyAdminPath(keyId, "rotate"),
        body: {},
      });
      if (forwarded.kind === "error") {
        if (forwarded.status === 404) {
          const local = await apiKeyService.getApiKeySecretAccessTarget(
            auth.workspaceId,
            keyId,
          );
          if (local) {
            return c.json(MAC_ONLY_MIGRATE_FIRST, 409);
          }
        }
        return c.json(forwarded.body, forwarded.status as 400);
      }
      const payload = forwarded.body as {
        apiKey?: CloudMintedShape;
        secret?: string;
      };
      const mirrorWarning = await mirrorCloudResponseLocally(auth, payload);
      const body =
        mirrorWarning && payload && typeof payload === "object"
          ? { ...payload, localMirrorWarning: mirrorWarning }
          : forwarded.body;
      return c.json(body, forwarded.status as 200);
    }

    try {
      const rotated = await apiKeyService.rotateApiKey(
        auth.workspaceId,
        keyId,
        actorFromAuth(auth, requestClientAddress(c)),
      );
      if (!rotated) {
        return c.json(notFound("API key"), 404);
      }
      const { notifyPeerOfEntityWrite } = await import(
        "../services/core-replication/nudge.js"
      );
      notifyPeerOfEntityWrite({
        workspaceId: auth.workspaceId,
        reason: "api_key",
        entity: "api_key",
        entityId: rotated.row.id,
        operation: "upsert",
      });
      return c.json({ apiKey: toApiKey(rotated.row), secret: rotated.secret });
    } catch (error) {
      if (error instanceof Error && error.message === "API_KEY_EXPIRED") {
        return c.json(
          badRequest(
            "Cannot rotate an expired key; extend or clear expiresAt first",
          ),
          400,
        );
      }
      if (
        error instanceof Error &&
        error.message === "EXPIRES_AT_BEYOND_ACTOR"
      ) {
        return c.json(
          badRequest(
            "Cannot rotate a key that outlives the acting API key; shorten its expiry first",
          ),
          400,
        );
      }
      throw error;
    }
  });

  app.delete("/api/v1/api-keys/:id", async (c) => {
    const auth = getAuth(c);
    if (!(await authCanManageApiKeys(auth))) {
      return c.json(
        auth.kind === "api_key" ? forbidden() : unauthorized(),
        auth.kind === "api_key" ? 403 : 401,
      );
    }

    const keyId = c.req.param("id");
    try {
      assertOwnerOrSelfKeyTarget({ auth, targetKeyId: keyId });
      await assertMayMutateRemonSessionKey({ auth, apiKeyId: keyId });
    } catch (error) {
      const ownerGate = remonOwnerGateBody(error);
      if (ownerGate) return c.json(ownerGate, 403);
      throw error;
    }

    if (shouldForwardApiKeyAdminToCloud()) {
      const actor = actorFromAuth(auth, requestClientAddress(c));
      const forwarded = await forwardMutationOrFail({
        auth,
        method: "POST",
        path: cloudApiKeyAdminPath(keyId, "revoke"),
        body: {},
      });
      if (forwarded.kind === "error") {
        // Mac-only keys: cloud 404 — revoke locally (monotonic / never blocked).
        // Only reachable for owner shell or self (cross-key refused above).
        if (forwarded.status === 404) {
          const row = await apiKeyService.revokeApiKey(
            auth.workspaceId,
            keyId,
            actor,
          );
          if (row) {
            return c.body(null, 204);
          }
        }
        return c.json(forwarded.body, forwarded.status as 400);
      }
      // Cloud revoke succeeded — tighten the local copy immediately.
      await apiKeyService
        .revokeApiKey(auth.workspaceId, keyId, actor)
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(
            `[api-key-admin] local revoke after cloud revoke failed for ${keyId}: ${message}`,
          );
          appendOpsLog("warn", "api-key local revoke after cloud failed", keyId);
        });
      return c.body(null, 204);
    }

    const row = await apiKeyService.revokeApiKey(
      auth.workspaceId,
      c.req.param("id"),
      actorFromAuth(auth, requestClientAddress(c)),
    );
    if (!row) {
      return c.json(notFound("API key"), 404);
    }
    const { notifyPeerOfEntityWrite } = await import(
      "../services/core-replication/nudge.js"
    );
    notifyPeerOfEntityWrite({
      workspaceId: auth.workspaceId,
      reason: "api_key",
      entity: "api_key",
      entityId: row.id,
      operation: "delete",
    });

    return c.body(null, 204);
  });
}
