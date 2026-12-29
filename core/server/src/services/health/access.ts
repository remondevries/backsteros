import { and, eq, isNull } from "drizzle-orm";

import { HEALTH_READ_SCOPE, HEALTH_WRITE_SCOPE, isHealthDeviceKeyScopes } from "@backsteros/contracts";

import { db } from "../../db/index.js";
import { apiKeyAuditLogs, apiKeys, projects } from "../../db/schema.js";
import { encryptWebhookSecret } from "../../lib/auto-review-webhook.js";
import { apiKeyLookupPrefix, generateApiKeySecret, hashApiKey, newId } from "../../lib/crypto.js";
import { isWorkspaceOwnerUserId } from "../../lib/workspace-owner.js";
import type { AuthContext } from "../../middleware/auth.js";

/**
 * Remon's own Firm session key reads health data as the owner. It does not
 * carry health:read in its stored scopes, because Firm copies its own scopes
 * onto every new key it creates.
 */
export const HEALTH_OWNER_API_KEY_IDS: readonly string[] = ["1qVj6sVm5u_hG54LTZhy-"];

/** Dennis's trainer key, granted health:read by migration 0248. */
export const DENNIS_HEALTH_API_KEY_ID = "v5MWl3raK2tzrP15qs2jC";

let ownerKeyIds = new Set(HEALTH_OWNER_API_KEY_IDS);

export function setHealthOwnerApiKeyIdsForTests(ids: readonly string[] | null): void {
  ownerKeyIds = new Set(ids ?? HEALTH_OWNER_API_KEY_IDS);
}

export async function isHealthOwner(auth: AuthContext | undefined): Promise<boolean> {
  if (!auth) return false;
  if (auth.kind === "local_shell") return isWorkspaceOwnerUserId(auth.workspaceId, auth.userId);
  return (
    auth.kind === "api_key" &&
    auth.apiKeyId != null &&
    auth.contactId == null &&
    ownerKeyIds.has(auth.apiKeyId) &&
    auth.scopes.includes("settings:write")
  );
}

/** Only the dedicated single-scope device key may write. */
export function canWriteHealth(auth: AuthContext | undefined): boolean {
  return Boolean(auth && auth.kind === "api_key" && auth.contactId == null && isHealthDeviceKeyScopes(auth.scopes));
}

/** Explicit health:read or Remon himself. Admin scopes never imply it. */
export async function canReadHealth(auth: AuthContext | undefined): Promise<boolean> {
  if (!auth) return false;
  if (auth.kind === "api_key") {
    if (auth.scopes.includes(HEALTH_WRITE_SCOPE)) return false;
    if (auth.scopes.includes(HEALTH_READ_SCOPE)) return true;
  }
  return isHealthOwner(auth);
}

/**
 * Mint the iPhone device key on this core. It is created here rather than
 * through the generic key admin route, so it works on local Core before the
 * cloud knows health scopes. A key minted on local Core stays local.
 */
export async function createHealthDeviceKey(auth: AuthContext, name: string, projectId: string | null = null) {
  const secret = generateApiKeySecret("legacy");
  const id = newId();
  const row = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(apiKeys)
      .values({
        id,
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        name,
        prefix: apiKeyLookupPrefix(secret),
        keyHash: hashApiKey(secret),
        secretCiphertext: encryptWebhookSecret(secret),
        scopes: [HEALTH_WRITE_SCOPE],
        contactId: null,
        projectId,
        updatedAt: new Date(),
      })
      .returning();
    await tx.insert(apiKeyAuditLogs).values({
      id: newId(),
      workspaceId: auth.workspaceId,
      apiKeyId: id,
      apiKeyName: name,
      action: "created",
      actorUserId: auth.userId,
      actorKind: auth.kind,
      actorApiKeyId: auth.apiKeyId,
    });
    return created!;
  });
  return { row, secret };
}

/** The project a device key is filed under. A label only, like Project keys. */
export async function findHealthDeviceKeyProject(workspaceId: string, projectId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)))
    .limit(1);
  return row?.id ?? null;
}

export async function revokeHealthDeviceKey(auth: AuthContext, id: string): Promise<boolean> {
  const [row] = await db
    .select({ scopes: apiKeys.scopes, name: apiKeys.name })
    .from(apiKeys)
    .where(and(eq(apiKeys.id, id), eq(apiKeys.workspaceId, auth.workspaceId), isNull(apiKeys.revokedAt)))
    .limit(1);
  if (!row || !isHealthDeviceKeyScopes(row.scopes)) return false;
  await db.transaction(async (tx) => {
    await tx.update(apiKeys).set({ revokedAt: new Date(), updatedAt: new Date() }).where(eq(apiKeys.id, id));
    await tx.insert(apiKeyAuditLogs).values({
      id: newId(),
      workspaceId: auth.workspaceId,
      apiKeyId: id,
      apiKeyName: row.name,
      action: "revoked",
      actorUserId: auth.userId,
      actorKind: auth.kind,
      actorApiKeyId: auth.apiKeyId,
    });
  });
  return true;
}
