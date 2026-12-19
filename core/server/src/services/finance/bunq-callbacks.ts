/**
 * bunq MUTATION callbacks → instant read-only transaction sync.
 *
 * bunq POSTs to `https://agent.backsteros.com/api/v1/webhooks/bunq/<token>`
 * on every balance change. The secret path token is the auth (bunq does not
 * sign callbacks). The body is never trusted: a valid callback only starts
 * the normal read-only sync through the shared gate, which re-reads payments
 * from the bunq API. Never creates, approves or sends payments.
 *
 * Opt-in: nothing registers until BUNQ_CALLBACK_TOKEN is set on cloud-core.
 */

import { timingSafeEqual } from "node:crypto";

import { isCloudCoreRole } from "../integration-sync/periodic-sync.js";

export const BUNQ_CALLBACK_TOKEN_ENV = "BUNQ_CALLBACK_TOKEN" as const;
export const BUNQ_CALLBACK_BASE_URL_ENV = "BUNQ_CALLBACK_BASE_URL" as const;
const DEFAULT_CALLBACK_BASE_URL = "https://agent.backsteros.com";
export const BUNQ_CALLBACK_CATEGORY = "MUTATION";
const MIN_TOKEN_LENGTH = 32;

export function bunqCallbackToken(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const token = env[BUNQ_CALLBACK_TOKEN_ENV]?.trim();
  return token && token.length >= MIN_TOKEN_LENGTH ? token : null;
}

export function bunqCallbackUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const token = bunqCallbackToken(env);
  if (!token) return null;
  const base = (env[BUNQ_CALLBACK_BASE_URL_ENV]?.trim() || DEFAULT_CALLBACK_BASE_URL)
    .replace(/\/+$/, "");
  return `${base}/api/v1/webhooks/bunq/${encodeURIComponent(token)}`;
}

export function isAuthorizedBunqCallback(
  pathToken: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const expected = bunqCallbackToken(env);
  if (!expected || !pathToken) return false;
  const a = Buffer.from(pathToken);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Starts the sync without awaiting so bunq gets its 200 at once. */
export async function handleBunqCallback(): Promise<{
  handled: boolean;
  skipped?: string;
  accounts?: number;
}> {
  if (!isCloudCoreRole()) return { handled: false, skipped: "not_cloud" };
  const { listBunqTransactionSyncTargets } = await import(
    "./bunq-transaction-sync-scheduler.js"
  );
  const { syncBankAccountFromBunq } = await import("./bunq-sync.js");
  const targets = await listBunqTransactionSyncTargets();
  for (const target of targets) {
    void syncBankAccountFromBunq(target.workspaceId, target.bankAccountId).catch(
      (error) => {
        console.warn(
          `[bunq-callback] sync failed ${target.bankAccountId}:`,
          error instanceof Error ? error.message : error,
        );
      },
    );
  }
  return { handled: true, accounts: targets.length };
}

/**
 * Idempotently add our MUTATION callback to each connected bunq user.
 * Existing filters (other apps, push) are always kept. Cloud-only, and only
 * when BUNQ_CALLBACK_TOKEN is set.
 */
export async function ensureBunqMutationCallbacks(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ registered: number; alreadyRegistered: number }> {
  const url = bunqCallbackUrl(env);
  if (!isCloudCoreRole(env) || !url) return { registered: 0, alreadyRegistered: 0 };
  const { listBunqTransactionSyncTargets } = await import(
    "./bunq-transaction-sync-scheduler.js"
  );
  const { getConnectedBunqClient } = await import("../bunq-settings.js");
  const workspaceIds = [
    ...new Set((await listBunqTransactionSyncTargets()).map((t) => t.workspaceId)),
  ];
  let registered = 0;
  let alreadyRegistered = 0;
  for (const workspaceId of workspaceIds) {
    const client = await getConnectedBunqClient(workspaceId);
    const added = await client.addNotificationFilterUrls([
      { category: BUNQ_CALLBACK_CATEGORY, notificationTarget: url },
    ]);
    if (added) registered += 1;
    else alreadyRegistered += 1;
  }
  return { registered, alreadyRegistered };
}
