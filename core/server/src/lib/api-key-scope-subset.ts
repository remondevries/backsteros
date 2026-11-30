/**
 * Prevent privilege escalation when minting or editing API keys (OS-214).
 * Callers authenticated as an API key may only grant scopes they already hold.
 * local_shell is unrestricted.
 */

import type { AuthContext } from "../middleware/auth.js";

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

/**
 * Throws SCOPE_ESCALATION when an API-key caller requests scopes it does not hold.
 * local_shell / powersync skip the check.
 */
export function assertScopesWithinCaller(input: {
  auth: Pick<AuthContext, "kind" | "scopes">;
  requestedScopes: readonly string[];
}): void {
  if (input.auth.kind !== "api_key") return;
  const missing = scopesMissingFromCaller(
    input.auth.scopes,
    input.requestedScopes,
  );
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
  auth: Pick<AuthContext, "kind" | "scopes">;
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
