/**
 * Prevent privilege escalation when minting or editing API keys (OS-214).
 * Callers authenticated as an API key may only grant scopes they already hold.
 * local_shell is unrestricted.
 */

import { APPLICATIONS_API_KEY_MARKER_SCOPE } from "@backsteros/contracts";

import type { AuthContext } from "../middleware/auth.js";
import {
  isOwnerAccessKeyAuth,
  type KeyAdminPolicyAuth,
} from "./api-key-cross-key-policy.js";

export function scopesMissingFromCaller(
  callerScopes: readonly string[] | null | undefined,
  requestedScopes: readonly string[],
): string[] {
  const held = new Set(
    (callerScopes ?? []).map((scope) => scope.trim()).filter(Boolean),
  );
  const missing: string[] = [];
  for (const scope of requestedScopes) {
    const trimmed = scope.trim();
    if (!trimmed) continue;
    if (!held.has(trimmed)) missing.push(trimmed);
  }
  return missing;
}

/** What a Contacts sync (CardDAV) key can reach: both address books, read and write. */
const CONTACTS_SYNC_REACH = ["contacts:write", "organizations:write"] as const;

/**
 * Access keys can never hold the `carddav` door scope, so a full Access key may
 * mint a Contacts sync key when it already has the same reach itself. Only for
 * exactly `["carddav"]`; mixed with any other scope the normal ceiling applies.
 */
function mayGrantContactsSync(
  auth: ScopeCeilingAuth,
  requestedScopes: readonly string[],
): boolean {
  return (
    requestedScopes.length === 1 &&
    requestedScopes[0]?.trim() === "carddav" &&
    isOwnerAccessKeyAuth({ apiKeyId: null, ...auth }) &&
    scopesMissingFromCaller(auth.scopes, CONTACTS_SYNC_REACH).length === 0
  );
}

/**
 * Throws SCOPE_ESCALATION when an API-key caller requests scopes it does not hold.
 * local_shell / powersync skip the check.
 */
/** Caller fields for the scope ceiling; the Access-key fields are optional (fail closed). */
export type ScopeCeilingAuth = Pick<AuthContext, "kind" | "scopes"> &
  Partial<Pick<KeyAdminPolicyAuth, "apiKeyId" | "contactId" | "apiKeyExpiresAt">>;

export function assertScopesWithinCaller(input: {
  auth: ScopeCeilingAuth;
  requestedScopes: readonly string[];
}): void {
  if (input.auth.kind !== "api_key") return;
  if (mayGrantContactsSync(input.auth, input.requestedScopes)) return;
  // A full Access key may mint Project (Applications) keys: the marker only
  // labels the key type and grants no data. Data scopes stay capped.
  const requested = isOwnerAccessKeyAuth({ apiKeyId: null, ...input.auth })
    ? input.requestedScopes.filter(
        (scope) => scope.trim() !== APPLICATIONS_API_KEY_MARKER_SCOPE,
      )
    : input.requestedScopes;
  const missing = scopesMissingFromCaller(input.auth.scopes, requested);
  if (missing.length === 0) return;
  throw Object.assign(
    new Error(
      `SCOPE_ESCALATION: cannot grant scopes the caller lacks (${missing.join(", ")})`,
    ),
    { status: 403, code: "forbidden", missingScopes: missing },
  );
}

/**
 * PATCH must not widen an existing key beyond its current scopes (OS-182),
 * and must still stay within the caller's scopes.
 */
export function assertScopePatchAllowed(input: {
  auth: ScopeCeilingAuth;
  existingScopes: readonly string[];
  nextScopes: readonly string[];
}): void {
  assertScopesWithinCaller({
    auth: input.auth,
    requestedScopes: input.nextScopes,
  });
  const existing = new Set(
    input.existingScopes.map((scope) => scope.trim()).filter(Boolean),
  );
  const widened = input.nextScopes
    .map((scope) => scope.trim())
    .filter(Boolean)
    .filter((scope) => !existing.has(scope));
  if (widened.length > 0) {
    throw Object.assign(
      new Error(
        `SCOPE_WIDEN_FORBIDDEN: cannot add scopes via update (${widened.join(", ")})`,
      ),
      { status: 403, code: "forbidden", missingScopes: widened },
    );
  }
}
