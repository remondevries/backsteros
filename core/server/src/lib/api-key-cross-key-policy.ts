/**
 * Fail-closed cross-key admin policy (OS-214 consolidated security pass).
 *
 * An API key may only reveal / rotate / revoke / PATCH itself.
 * Only the owner session (`local_shell`) may act on another key's id —
 * checked BEFORE any local DB lookup or Mac→cloud forward so missing
 * Mac rows cannot open a forward-as-owner hole.
 */

import type { AuthContext } from "../middleware/auth.js";

export function isOwnerShellAuth(
  auth: Pick<AuthContext, "kind">,
): boolean {
  return auth.kind === "local_shell";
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
  auth: Pick<AuthContext, "kind" | "apiKeyId">;
  targetKeyId: string;
}): void {
  if (isOwnerShellAuth(input.auth)) return;
  if (isSelfApiKeyTarget(input.auth, input.targetKeyId)) return;
  throw Object.assign(
    new Error(
      "CROSS_KEY_FORBIDDEN: API keys can only manage their own key; owner session required for other keys",
    ),
    { status: 403, code: "forbidden" },
  );
}

/**
 * Contact binding on create/update — owner session only.
 * Any non-empty contactId (agent contact, Remon's contact, …) is refused
 * for API-key callers.
 */
export function assertMaySetApiKeyContactBinding(input: {
  auth: Pick<AuthContext, "kind">;
  contactId: string | null | undefined;
}): void {
  const contactId = input.contactId?.trim() ?? "";
  if (!contactId) return;
  if (isOwnerShellAuth(input.auth)) return;
  throw Object.assign(
    new Error(
      "CONTACT_BIND_FORBIDDEN: only the owner session may set or change an API key's contact binding",
    ),
    { status: 403, code: "forbidden" },
  );
}
