/**
 * OS-223: who may call the unlock-request endpoints. Pure helpers, no DB.
 */
import {
  isAccessApiKey,
  isApplicationsApiKey,
  isPortalRestrictedApiKeyScopes,
} from "@backsteros/contracts";

import type { AuthContext } from "../middleware/auth.js";

type UnlockAuth = Pick<AuthContext, "kind" | "apiKeyId" | "contactId" | "scopes">;

function isInternalApiKey(auth: UnlockAuth): boolean {
  if (auth.kind !== "api_key" || !auth.apiKeyId) return false;
  const scopes = auth.scopes ?? [];
  if (isPortalRestrictedApiKeyScopes(scopes)) return false;
  return scopes.some((scope) => scope.includes(":"));
}

function hasWriteScope(auth: UnlockAuth): boolean {
  return (auth.scopes ?? []).some((scope) => scope.endsWith(":write"));
}

/** Any agent key (or an Access/Applications key, or the owner shell). */
export function canRequestUnlock(auth: UnlockAuth): boolean {
  if (auth.kind === "local_shell") return true;
  return isInternalApiKey(auth);
}

/** Owner shell or an owner Access key. Never agent or Applications keys. */
export function canApproveUnlock(auth: UnlockAuth): boolean {
  if (auth.kind === "local_shell") return true;
  if (!isInternalApiKey(auth) || auth.contactId !== null) return false;
  return isAccessApiKey(auth) && auth.scopes.includes("settings:write");
}

/**
 * Mac helper calls (result, resolve-all). When UNLOCK_HELPER_API_KEY_IDS is
 * set, only those keys qualify. Otherwise an unbound Access or Applications
 * key with a write scope, or the owner shell. Agent persona keys never.
 */
export function canReportUnlock(
  auth: UnlockAuth,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const allowed = (env.UNLOCK_HELPER_API_KEY_IDS ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (allowed.length > 0) {
    return auth.kind === "api_key" && !!auth.apiKeyId && allowed.includes(auth.apiKeyId);
  }
  if (auth.kind === "local_shell") return true;
  if (!isInternalApiKey(auth) || auth.contactId !== null) return false;
  if (!isAccessApiKey(auth) && !isApplicationsApiKey(auth)) return false;
  return hasWriteScope(auth);
}
