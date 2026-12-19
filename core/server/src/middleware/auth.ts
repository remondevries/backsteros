import type { Context, Next } from "hono";
import { and, eq, isNull } from "drizzle-orm";

import type { ApiKeyScope } from "@backsteros/contracts";

import { db } from "../db/index.js";
import { apiKeys } from "../db/schema.js";
import {
  apiKeyLookupPrefix,
  hashApiKey,
  hasAnyScope,
  hasScope,
  isApiKeySecretFormat,
} from "../lib/crypto.js";
import {
  isLocalShellAuthEnabled,
  isLocalShellBearerToken,
  resolveLocalShellOwner,
} from "../services/local-shell-auth.js";
import { warmVaultPathCache } from "../services/vault-settings.js";
import {
  shouldEmitUnauthorizedLog,
  UNAUTHORIZED_LOG_INTERVAL_MS,
} from "./unauthorized-log.js";

export {
  shouldEmitUnauthorizedLog,
  UNAUTHORIZED_LOG_INTERVAL_MS,
} from "./unauthorized-log.js";

const unauthorizedLogLastAt = new Map<string, number>();

export function resetUnauthorizedLogStateForTests(): void {
  unauthorizedLogLastAt.clear();
}

/**
 * Resolve an API key **name** for 401 audit (never the secret).
 * Includes revoked rows so a stale island/CLI key is identifiable.
 */
export async function resolveApiKeyNameForAudit(
  secret: string,
): Promise<string> {
  const prefix = apiKeyLookupPrefix(secret);
  const keyHash = hashApiKey(secret);
  const [row] = await db
    .select({
      name: apiKeys.name,
      revokedAt: apiKeys.revokedAt,
      expiresAt: apiKeys.expiresAt,
    })
    .from(apiKeys)
    .where(and(eq(apiKeys.prefix, prefix), eq(apiKeys.keyHash, keyHash)))
    .limit(1);
  if (!row) {
    return "unknown";
  }
  if (row.revokedAt) {
    return `${row.name} (revoked)`;
  }
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    return `${row.name} (expired)`;
  }
  return row.name;
}

function bearerKindLabel(token: string | null): string {
  if (!token) {
    return "missing";
  }
  if (isApiKeySecretFormat(token)) {
    return "api_key";
  }
  if (isLocalShellBearerToken(token)) {
    return "local_shell";
  }
  return "unsupported";
}

/**
 * OS-63: on 401, log User-Agent + API key **name** (never the secret),
 * rate-limited per client/route so a 15s poller does not flood the log.
 */
export async function logUnauthorizedRequest(input: {
  method: string;
  path: string;
  userAgent?: string | null;
  authorization?: string | null;
}): Promise<void> {
  const authorization = input.authorization ?? undefined;
  let keyName: string;
  if (authorization?.startsWith("Basic ")) {
    // Never log the password — only whether Basic was present / looks like an API key.
    const { parseBasicAuthCredentials, isApiKeySecret } = await import(
      "../services/carddav/auth.js"
    );
    const basic = parseBasicAuthCredentials(authorization);
    if (!basic?.password) {
      keyName = "basic_malformed";
    } else if (isApiKeySecret(basic.password)) {
      try {
        keyName = `basic:${await resolveApiKeyNameForAudit(basic.password)}`;
      } catch {
        keyName = "basic:api_key_unknown";
      }
    } else {
      keyName = `basic:shared_or_other user=${JSON.stringify(basic.username)} len=${basic.password.length}`;
    }
  } else {
    const token = getBearerToken(authorization);
    const kind = bearerKindLabel(token);
    keyName = kind;
    if (kind === "api_key" && token) {
      try {
        keyName = await resolveApiKeyNameForAudit(token);
      } catch {
        keyName = "unknown";
      }
    }
  }

  const ua = (input.userAgent ?? "").trim() || "-";
  const bucket = `${ua}\0${keyName}\0${input.method} ${input.path}`;
  if (
    !shouldEmitUnauthorizedLog(
      unauthorizedLogLastAt,
      bucket,
      Date.now(),
      UNAUTHORIZED_LOG_INTERVAL_MS,
    )
  ) {
    return;
  }

  console.warn(
    `[auth] 401 ${input.method} ${input.path} ua=${JSON.stringify(ua)} apiKey=${JSON.stringify(keyName)}`,
  );
}

export type AuthKind = "api_key" | "local_shell" | "powersync";

export type AuthContext = {
  kind: AuthKind;
  userId: string | null;
  /** Legacy users.clerk_id sentinel (e.g. local_shell); not a Clerk session. */
  clerkUserId: string | null;
  apiKeyId: string | null;
  /** API key label (never the secret) — used for per-request audit logs. */
  apiKeyName?: string | null;
  /** The calling API key's expiry (null = never); unset for other auth kinds. */
  apiKeyExpiresAt?: Date | null;
  contactId: string | null;
  workspaceId: string;
  membershipRole: string | null;
  scopes: ApiKeyScope[];
};

/** Local-shell bearer — owner UI on local-core. */
export function isOwnerShellAuth(auth: AuthContext | undefined | null): boolean {
  if (!auth?.userId) return false;
  return auth.kind === "local_shell";
}

declare module "hono" {
  interface ContextVariableMap {
    auth: AuthContext;
  }
}

function unauthorized(message = "Unauthorized") {
  return { error: message, code: "unauthorized" as const };
}

function getBearerToken(authorization: string | undefined): string | null {
  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }
  return authorization.slice("Bearer ".length).trim();
}

export async function authenticateApiKey(secret: string): Promise<AuthContext | null> {
  const prefix = apiKeyLookupPrefix(secret);
  const keyHash = hashApiKey(secret);

  const [row] = await db
    .select()
    .from(apiKeys)
    .where(
      and(
        eq(apiKeys.prefix, prefix),
        eq(apiKeys.keyHash, keyHash),
        isNull(apiKeys.revokedAt),
      ),
    )
    .limit(1);

  if (!row) {
    return null;
  }

  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    return null;
  }

  return {
    kind: "api_key",
    userId: row.userId,
    clerkUserId: null,
    apiKeyId: row.id,
    apiKeyName: row.name,
    apiKeyExpiresAt: row.expiresAt ?? null,
    contactId: row.contactId,
    workspaceId: row.workspaceId,
    membershipRole: null,
    scopes: row.scopes as ApiKeyScope[],
  };
}

export async function authenticateLocalShell(
  token: string,
): Promise<AuthContext | null> {
  if (!isLocalShellAuthEnabled() || !isLocalShellBearerToken(token)) {
    return null;
  }

  const owner = await resolveLocalShellOwner();
  return {
    kind: "local_shell",
    userId: owner.userId,
    clerkUserId: owner.clerkUserId,
    apiKeyId: null,
    contactId: null,
    workspaceId: owner.workspaceId,
    membershipRole: owner.membershipRole,
    scopes: [],
  };
}

export async function resolveAuth(authorization: string | undefined): Promise<AuthContext | null> {
  const token = getBearerToken(authorization);
  if (!token) {
    return null;
  }

  let auth: AuthContext | null = null;
  if (isApiKeySecretFormat(token)) {
    auth = await authenticateApiKey(token);
  } else if (isLocalShellBearerToken(token)) {
    auth = await authenticateLocalShell(token);
  }

  if (auth) {
    try {
      await warmVaultPathCache(auth.workspaceId);
    } catch {
      /* vault optional until configured */
    }
  }
  return auth;
}

/**
 * Resolve auth from Bearer (API) or Basic (CardDAV).
 * Basic password: live `sk_live_…` API key, or optional `CARDDAV_PASSWORD`.
 */
export async function resolveAuthFlexible(
  authorization: string | undefined,
): Promise<AuthContext | null> {
  const bearer = await resolveAuth(authorization);
  if (bearer) return bearer;

  const {
    parseBasicAuthCredentials,
    isApiKeySecret,
    authenticateCardDavSharedPassword,
  } = await import("../services/carddav/auth.js");
  const basic = parseBasicAuthCredentials(authorization);
  if (!basic?.password) return null;

  const auth =
    authenticateCardDavSharedPassword(basic.password) ??
    (isApiKeySecret(basic.password)
      ? await authenticateApiKey(basic.password)
      : null);
  if (auth) {
    try {
      await warmVaultPathCache(auth.workspaceId);
    } catch {
      /* vault optional */
    }
  }
  return auth;
}

export function requireApiKeyScope(...requiredScopes: ApiKeyScope[]) {
  return async (c: Context, next: Next) => {
    const auth = c.get("auth");

    if (!auth || auth.kind !== "api_key") {
      return c.json(unauthorized("API key required"), 401);
    }

    if (!hasAnyScope(auth.scopes, requiredScopes)) {
      return c.json(
        { error: "Insufficient scope", code: "forbidden" as const },
        403,
      );
    }

    await next();
  };
}

export function requireScope(scope: ApiKeyScope) {
  return (auth: AuthContext | undefined): boolean => {
    if (!auth) {
      return false;
    }
    if (auth.kind === "local_shell") {
      return Boolean(auth.membershipRole);
    }
    return hasScope(auth.scopes, scope);
  };
}
