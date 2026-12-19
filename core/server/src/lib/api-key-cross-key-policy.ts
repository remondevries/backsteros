/**
 * Fail-closed cross-key admin policy (OS-214 consolidated security pass).
 *
 * An API key may only reveal / rotate / revoke / PATCH itself.
 * Only the owner session (`local_shell`) or an owner Access key may act on
 * another key's id — checked BEFORE any local DB lookup or Mac→cloud forward
 * so missing Mac rows cannot open a forward-as-owner hole.
 */

import type { AuthContext } from "../middleware/auth.js";

export function isOwnerShellAuth(
  auth: Pick<AuthContext, "kind">,
): boolean {
  return auth.kind === "local_shell";
}

/** Caller fields the key-admin policies read. */
export type KeyAdminPolicyAuth = Pick<AuthContext, "kind" | "apiKeyId"> & {
  /**
   * The calling key's contact. Must be exactly `null` (known unbound) for the
   * Access-key powers below; `undefined` (unknown) fails closed.
   */
  contactId?: string | null;
  scopes?: readonly string[];
  /** The calling key's expiry; must be exactly `null` (never) — see below. */
  apiKeyExpiresAt?: Date | null;
};

/**
 * Owner Access key: an API key with no contact that holds `settings:write`
 * (Firm, Macbook, …). Agent keys have a contact; Applications, TV and
 * Contacts-sync keys never hold `settings:write`. These may manage other
 * keys, like the owner session.
 *
 * The caller must never expire: a temporary key that could copy or rotate a
 * permanent one would outlive its own expiry. Unknown expiry fails closed.
 */
export function isOwnerAccessKeyAuth(auth: KeyAdminPolicyAuth): boolean {
  if (auth.kind !== "api_key") return false;
  if (!auth.apiKeyId?.trim()) return false;
  if (auth.contactId !== null) return false;
  if (auth.apiKeyExpiresAt !== null) return false;
  return (auth.scopes ?? []).includes("settings:write");
}

/** Owner session or owner Access key. */
export function mayManageOtherApiKeys(auth: KeyAdminPolicyAuth): boolean {
  return isOwnerShellAuth(auth) || isOwnerAccessKeyAuth(auth);
}

/** True when the API-key caller is targeting its own key id. */
export function isSelfApiKeyTarget(
  auth: Pick<AuthContext, "kind" | "apiKeyId">,
  targetKeyId: string,
): boolean {
  if (auth.kind !== "api_key") return false;
  const selfId = auth.apiKeyId?.trim() ?? "";
  const target = targetKeyId.trim();
  return Boolean(selfId) && selfId === target;
}

/**
 * Throws CROSS_KEY_FORBIDDEN when an API key targets a different key id.
 * local_shell is unrestricted. Call before lookup / forward.
 */
export function assertOwnerOrSelfKeyTarget(input: {
  auth: KeyAdminPolicyAuth;
  targetKeyId: string;
}): void {
  if (mayManageOtherApiKeys(input.auth)) return;
  if (isSelfApiKeyTarget(input.auth, input.targetKeyId)) return;
  throw Object.assign(
    new Error(
      "CROSS_KEY_FORBIDDEN: API keys can only manage their own key; owner session or an Access key required for other keys",
    ),
    { status: 403, code: "forbidden" },
  );
}

/**
 * Contact binding on create/update — owner session or owner Access key.
 * Any non-empty contactId (agent contact, Remon's contact, …) is refused
 * for other API-key callers. Callers must also run `assertMayBindOwnerContact`:
 * Remon's own contact stays limited to Remon's own sessions.
 */
export function assertMaySetApiKeyContactBinding(input: {
  auth: KeyAdminPolicyAuth;
  contactId: string | null | undefined;
}): void {
  const contactId = input.contactId?.trim() ?? "";
  if (!contactId) return;
  if (mayManageOtherApiKeys(input.auth)) return;
  throw Object.assign(
    new Error(
      "CONTACT_BIND_FORBIDDEN: only the owner session or an Access key may set or change an API key's contact binding",
    ),
    { status: 403, code: "forbidden" },
  );
}
