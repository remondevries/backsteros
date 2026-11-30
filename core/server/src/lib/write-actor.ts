import { isPortalRestrictedApiKeyScopes } from "@backsteros/contracts";

import type { AuthContext } from "../middleware/auth.js";

export type TaskWriteActor = {
  userId: string | null;
  contactId?: string | null;
  kind?: "user" | "agent" | "contact";
};

/** Prefer a contact attached to an API key so Grok/other agents show as that person. */
export function writeActorFromAuth(
  auth: AuthContext,
  activityActor?: "user" | "agent",
): TaskWriteActor {
  if (auth.contactId) {
    return {
      userId: null,
      contactId: auth.contactId,
      kind: "contact",
    };
  }
  if (activityActor === "agent") {
    return { userId: null, kind: "agent" };
  }
  return { userId: auth.userId, kind: "user" };
}

/**
 * Resolve the comment write actor.
 *
 * OS-214: API keys cannot stamp authorship as an arbitrary contact.
 * Override is allowed only when it matches the key's own contactId, or when
 * the key is portal-scoped (client portal writes as the client contact).
 */
export function writeActorForComment(
  auth: AuthContext,
  options?: {
    activityActor?: "user" | "agent";
    authorContactId?: string | null;
  },
): TaskWriteActor {
  const override = options?.authorContactId?.trim() || null;
  if (override && auth.apiKeyId) {
    const keyContact = auth.contactId?.trim() || "";
    const portal = isPortalRestrictedApiKeyScopes(auth.scopes);
    if (portal || (keyContact && keyContact === override)) {
      return {
        userId: null,
        contactId: override,
        kind: "contact",
      };
    }
    // Spoofed override — ignore and fall through to key/auth identity.
  }
  if (options?.activityActor === "agent") {
    // API keys with an attached contact still show as that person.
    if (auth.contactId) {
      return {
        userId: null,
        contactId: auth.contactId,
        kind: "contact",
      };
    }
    return { userId: null, kind: "agent" };
  }
  return writeActorFromAuth(auth, options?.activityActor);
}
