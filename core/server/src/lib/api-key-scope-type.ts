/**
 * Scope PATCH must not change key type (OS-214).
 * Narrowing is allowed; dropping markers / agent-required shape is not.
 */

import {
  APPLICATIONS_API_KEY_MARKER_SCOPE,
  PORTAL_API_KEY_MARKER_SCOPE,
  sanitizeAccessKeyScopes,
  sanitizeAgentKeyScopes,
  sanitizeApplicationsKeyScopes,
  isExclusiveDoorApiKeyScopes,
} from "@backsteros/contracts";

export function assertScopeNarrowPreservesKeyType(input: {
  contactId: string | null;
  existingScopes: readonly string[];
  nextScopes: readonly string[];
}): void {
  const existing = input.existingScopes.map((s) => s.trim()).filter(Boolean);
  const next = input.nextScopes.map((s) => s.trim()).filter(Boolean);

  if (isExclusiveDoorApiKeyScopes(existing)) {
    // Door keys are single-scope; refuse any scope rewrite via PATCH.
    const same =
      existing.length === next.length &&
      existing.every((scope, index) => scope === next[index]);
    if (!same) {
      throw Object.assign(
        new Error(
          "SCOPE_TYPE_CHANGE_FORBIDDEN: door keys cannot change scopes via update",
        ),
        { status: 403, code: "forbidden" },
      );
    }
    return;
  }

  const hadApplications = existing.includes(APPLICATIONS_API_KEY_MARKER_SCOPE);
  const hasApplications = next.includes(APPLICATIONS_API_KEY_MARKER_SCOPE);
  if (hadApplications && !hasApplications) {
    throw Object.assign(
      new Error(
        "SCOPE_TYPE_CHANGE_FORBIDDEN: cannot drop the applications marker",
      ),
      { status: 403, code: "forbidden" },
    );
  }

  const hadPortal = existing.includes(PORTAL_API_KEY_MARKER_SCOPE);
  const hasPortal = next.includes(PORTAL_API_KEY_MARKER_SCOPE);
  if (hadPortal && !hasPortal) {
    throw Object.assign(
      new Error("SCOPE_TYPE_CHANGE_FORBIDDEN: cannot drop the portal marker"),
      { status: 403, code: "forbidden" },
    );
  }

  if (input.contactId != null) {
    try {
      const sanitized = sanitizeAgentKeyScopes(next);
      if (sanitized.length === 0) {
        throw new Error("AGENT_SCOPES_REQUIRED");
      }
      if (sanitized.length !== next.length) {
        throw Object.assign(
          new Error(
            "SCOPE_TYPE_CHANGE_FORBIDDEN: agent keys cannot gain settings or door scopes via update",
          ),
          { status: 403, code: "forbidden" },
        );
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("SCOPE_TYPE_CHANGE")
      ) {
        throw error;
      }
      throw Object.assign(
        new Error(
          "SCOPE_TYPE_CHANGE_FORBIDDEN: agent key scopes would become invalid",
        ),
        { status: 403, code: "forbidden" },
      );
    }
    return;
  }

  if (hadApplications) {
    try {
      sanitizeApplicationsKeyScopes(next);
    } catch {
      throw Object.assign(
        new Error(
          "SCOPE_TYPE_CHANGE_FORBIDDEN: applications key scopes would become invalid",
        ),
        { status: 403, code: "forbidden" },
      );
    }
    return;
  }

  try {
    const sanitized = sanitizeAccessKeyScopes(next);
    if (sanitized.length === 0) {
      throw new Error("ACCESS_SCOPES_REQUIRED");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "ACCESS_SCOPES_INVALID") {
      throw Object.assign(
        new Error(
          "SCOPE_TYPE_CHANGE_FORBIDDEN: access key scopes would become invalid",
        ),
        { status: 403, code: "forbidden" },
      );
    }
    throw Object.assign(
      new Error(
        "SCOPE_TYPE_CHANGE_FORBIDDEN: access key scopes would become invalid",
      ),
      { status: 403, code: "forbidden" },
    );
  }
}
