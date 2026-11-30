/**
 * Resolve the acting user for ownership / authorship (OS-212 / OS-213 / OS-214).
 *
 * API keys created by Remon all share `api_keys.user_id` = Remon. Agent
 * persona keys (contact-bound, not the owner's own contact) and other
 * non-human keys get a dedicated synthetic `users` row so ownership checks
 * can tell them apart — without rotating secrets.
 *
 * Actor ids are deterministic (sha256 → 21 hex chars) so local + cloud agree
 * without twin rows. Contact-bound agents are keyed by contact id so key
 * rotation keeps the same author identity; unlinked service keys are keyed
 * by api_key id until they are attached to a contact.
 *
 * Remon session keys (OS-214 review): allowlist by **api key id only**
 * (fail closed — names never grant Remon). Hardcoded live ids below; also set
 * `REMON_SESSION_API_KEY_IDS` on both cores to the same value for ops clarity.
 *
 * Revoke / rotate (OS-213):
 * - Rotate keeps the same `api_keys.id` + contact → same actor; comments stay
 *   owned by that actor and editable after the new secret authenticates.
 * - Revoke stops authentication for that secret only. The synthetic actor row
 *   is **not** deleted or soft-locked.
 */

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import type { AuthContext } from "../middleware/auth.js";
import { apiKeyContactIsWorkspaceOwner } from "../services/api-keys.js";

/** Live Remon device / session key ids (identical on Mac + cloud). */
export const REMON_SESSION_API_KEY_IDS = [
  "6m9ki58Eft-KGiV2ZYv5I", // Macbook
  "8wGRcc-dVneZVq20ljFOw", // iPhone
  "p_H6OXHZKzMM672csqahd", // Dynamic Island
  "1qVj6sVm5u_hG54LTZhy-", // Firm
] as const;

/** Exact env value to set on both cores (comma-separated, no spaces required). */
export const REMON_SESSION_API_KEY_IDS_ENV_VALUE =
  REMON_SESSION_API_KEY_IDS.join(",");

/** @deprecated Names never grant Remon (fail closed). Kept for docs/tests only. */
export const REMON_SESSION_API_KEY_NAMES = [
  "Macbook",
  "iPhone",
  "Dynamic Island",
  "Firm",
] as const;

function parseRemonSessionApiKeyIds(
  raw: string | null | undefined = process.env.REMON_SESSION_API_KEY_IDS,
): Set<string> {
  const fromEnv = (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  // Hardcoded live ids always apply so Remon's devices work even if env is
  // missing; env may add extra ids. Names are never consulted.
  return new Set<string>([...REMON_SESSION_API_KEY_IDS, ...fromEnv]);
}

let remonSessionApiKeyIds = parseRemonSessionApiKeyIds();

/** Test helper — replace the full id allowlist (does not re-merge defaults). */
export function setRemonSessionApiKeyIdsForTests(ids: readonly string[]): void {
  remonSessionApiKeyIds = new Set(
    ids.map((id) => id.trim()).filter(Boolean),
  );
}

/** Reload ids from hardcoded defaults + env. */
export function reloadRemonSessionApiKeyIdsFromEnv(): void {
  remonSessionApiKeyIds = parseRemonSessionApiKeyIds();
}

export function listRemonSessionApiKeyIds(): string[] {
  return [...remonSessionApiKeyIds];
}

/** @deprecated Names never grant Remon. */
export function isRemonSessionApiKeyName(
  _name: string | null | undefined,
): boolean {
  return false;
}

/**
 * True when this API key should keep acting as Remon (workspace owner user id).
 * Fail closed: id allowlist only — a key named "Firm" with another id is not Remon.
 */
export function isRemonSessionApiKey(input: {
  apiKeyId?: string | null;
  apiKeyName?: string | null;
}): boolean {
  const id = input.apiKeyId?.trim() || "";
  return Boolean(id) && remonSessionApiKeyIds.has(id);
}

function stableActorUserId(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 21);
}

export function agentActorClerkIdForContact(contactId: string): string {
  return `agent:contact:${contactId}`;
}

/** Non-agent contact authors (0219) — no login, not role=agent. */
export function contactAuthorClerkId(contactId: string): string {
  return `contact:author:${contactId}`;
}

export function agentActorClerkIdForApiKey(apiKeyId: string): string {
  return `agent:api_key:${apiKeyId}`;
}

/** @deprecated Prefer contact- or key-specific helpers (OS-213). */
export function agentActorClerkId(apiKeyId: string): string {
  return agentActorClerkIdForApiKey(apiKeyId);
}

export function agentActorUserIdForContact(contactId: string): string {
  return stableActorUserId(agentActorClerkIdForContact(contactId));
}

export function contactAuthorUserId(contactId: string): string {
  return stableActorUserId(contactAuthorClerkId(contactId));
}

export function agentActorUserIdForApiKey(apiKeyId: string): string {
  return stableActorUserId(agentActorClerkIdForApiKey(apiKeyId));
}

async function ensureActorUser(input: {
  id: string;
  clerkId: string;
  displayName?: string | null;
  role: "agent" | "contact_author";
}): Promise<string> {
  const [byClerk] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.clerkId, input.clerkId))
    .limit(1);
  if (byClerk?.id) return byClerk.id;

  const [byId] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, input.id))
    .limit(1);
  if (byId?.id) return byId.id;

  const displayName =
    input.displayName?.trim() || `Actor ${input.clerkId.slice(0, 24)}`;
  try {
    await db.insert(users).values({
      id: input.id,
      clerkId: input.clerkId,
      email: null,
      displayName,
      role: input.role,
    });
    return input.id;
  } catch {
    const [again] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkId, input.clerkId))
      .limit(1);
    if (again?.id) return again.id;
    const [againId] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, input.id))
      .limit(1);
    if (againId?.id) return againId.id;
    throw new Error(`Could not ensure actor for ${input.clerkId}`);
  }
}

/** Ensure a durable actor user for a contact-bound agent persona. */
export async function ensureAgentActorUserIdForContact(input: {
  contactId: string;
  displayName?: string | null;
}): Promise<string> {
  const contactId = input.contactId.trim();
  if (!contactId) throw new Error("contactId required for agent actor");
  const clerkId = agentActorClerkIdForContact(contactId);
  return ensureActorUser({
    id: agentActorUserIdForContact(contactId),
    clerkId,
    displayName: input.displayName,
    role: "agent",
  });
}

/** Ensure a durable actor user for an unlinked (no contact) service key. */
export async function ensureAgentActorUserIdForApiKey(input: {
  apiKeyId: string;
  displayName?: string | null;
}): Promise<string> {
  const apiKeyId = input.apiKeyId.trim();
  if (!apiKeyId) throw new Error("apiKeyId required for agent actor");
  const clerkId = agentActorClerkIdForApiKey(apiKeyId);
  return ensureActorUser({
    id: agentActorUserIdForApiKey(apiKeyId),
    clerkId,
    displayName: input.displayName,
    role: "agent",
  });
}

/**
 * Backward-compatible helper (OS-212): key-tied actor.
 * Prefer {@link ensureAgentActorUserIdForContact} when a contact is known.
 */
export async function ensureAgentActorUserId(input: {
  apiKeyId: string;
  displayName?: string | null;
  contactId?: string | null;
}): Promise<string> {
  const contactId = input.contactId?.trim();
  if (contactId) {
    return ensureAgentActorUserIdForContact({
      contactId,
      displayName: input.displayName,
    });
  }
  return ensureAgentActorUserIdForApiKey(input);
}

/**
 * User id used for comment ownership / PowerSync JWT `user_id` / stamping.
 * - local_shell / powersync JWT → claim as-is
 * - owner-contact Access keys + Remon session key ids → Remon `auth.userId`
 * - contact-bound agent personas → deterministic contact actor
 * - other API keys (no contact) → deterministic key actor
 */
export async function resolveActingUserId(
  auth: AuthContext,
): Promise<string | null> {
  const ownerUserId = auth.userId?.trim() || null;
  if (auth.kind === "local_shell" || auth.kind === "powersync") {
    return ownerUserId;
  }
  if (!ownerUserId) return null;
  if (auth.kind !== "api_key" || !auth.apiKeyId) {
    return ownerUserId;
  }

  if (auth.contactId) {
    if (await apiKeyContactIsWorkspaceOwner(auth)) {
      return ownerUserId;
    }
    return ensureAgentActorUserIdForContact({
      contactId: auth.contactId,
      displayName: auth.apiKeyName,
    });
  }

  if (
    isRemonSessionApiKey({
      apiKeyId: auth.apiKeyId,
      apiKeyName: auth.apiKeyName,
    })
  ) {
    return ownerUserId;
  }

  return ensureAgentActorUserIdForApiKey({
    apiKeyId: auth.apiKeyId,
    displayName: auth.apiKeyName,
  });
}
