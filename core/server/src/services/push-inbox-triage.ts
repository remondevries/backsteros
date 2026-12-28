import { and, eq } from "drizzle-orm";
import type {
  AgentAttentionNotificationPayload,
  FirmChatMessageNotificationPayload,
  InboxTriageNotificationPayload,
  InboxUpdatedNotificationPayload,
} from "@backsteros/contracts";

import { devicePushTokens, workspaces } from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import {
  apnsConfigFromEnv,
  apnsJwt,
  dropDeadApnsToken,
  logMissingApnsEnvOnce,
  pushRouteForToken,
  sendApnsAlert,
} from "./apns-push.js";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const DEDUPE_TTL_MS = 60_000;
const recentNotificationKeys = new Map<string, number>();

export type WorkspacePushPayload =
  | InboxTriageNotificationPayload
  | InboxUpdatedNotificationPayload
  | AgentAttentionNotificationPayload
  | FirmChatMessageNotificationPayload;

export function clearInboxTriagePushDedupe(): void {
  recentNotificationKeys.clear();
}

export function shouldSkipInboxTriagePush(key: string, now = Date.now()): boolean {
  pruneDedupe(now);
  const trimmed = key.trim();
  if (!trimmed) return true;
  if (recentNotificationKeys.has(trimmed)) return true;
  recentNotificationKeys.set(trimmed, now + DEDUPE_TTL_MS);
  return false;
}

function pruneDedupe(now: number): void {
  for (const [key, expiresAt] of recentNotificationKeys) {
    if (expiresAt <= now) recentNotificationKeys.delete(key);
  }
}

async function getDb() {
  const { db } = await import("../db/index.js");
  return db;
}

export async function upsertDevicePushToken(input: {
  workspaceId: string;
  userId: string;
  platform: string;
  token: string;
  deviceName?: string | null;
  bundleId?: string | null;
}) {
  const token = input.token.trim();
  if (!token) throw new Error("PUSH_TOKEN_REQUIRED");
  const bundleId = input.bundleId?.trim() || null;
  const db = await getDb();

  const [existing] = await db
    .select({ id: devicePushTokens.id })
    .from(devicePushTokens)
    .where(eq(devicePushTokens.token, token))
    .limit(1);

  if (existing) {
    const [row] = await db
      .update(devicePushTokens)
      .set({
        workspaceId: input.workspaceId,
        userId: input.userId,
        platform: input.platform,
        deviceName: input.deviceName ?? null,
        // Older clients omit bundleId; keep whatever the token registered with.
        ...(bundleId ? { bundleId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(devicePushTokens.id, existing.id))
      .returning();
    return row ?? null;
  }

  const [row] = await db
    .insert(devicePushTokens)
    .values({
      id: newId(),
      workspaceId: input.workspaceId,
      userId: input.userId,
      platform: input.platform,
      token,
      deviceName: input.deviceName ?? null,
      bundleId,
    })
    .returning();
  return row ?? null;
}

export async function deleteDevicePushToken(input: {
  workspaceId: string;
  userId: string;
  token: string;
}) {
  const token = input.token.trim();
  if (!token) return false;
  const db = await getDb();
  const rows = await db
    .delete(devicePushTokens)
    .where(eq(devicePushTokens.token, token))
    .returning({ id: devicePushTokens.id });
  return rows.length > 0;
}

/** Workspace-scoped delete for Firm's API-key registration route. */
export async function deleteWorkspaceDevicePushToken(input: {
  workspaceId: string;
  token: string;
}) {
  const token = input.token.trim();
  if (!token) return false;
  const db = await getDb();
  const rows = await db
    .delete(devicePushTokens)
    .where(
      and(
        eq(devicePushTokens.workspaceId, input.workspaceId),
        eq(devicePushTokens.token, token),
      ),
    )
    .returning({ id: devicePushTokens.id });
  return rows.length > 0;
}

/** API keys often have no userId. device_push_tokens.user_id is required. */
export async function resolveDevicePushUserId(input: {
  workspaceId: string;
  userId: string | null | undefined;
}): Promise<string | null> {
  const direct = input.userId?.trim();
  if (direct) return direct;
  const db = await getDb();
  const [workspace] = await db
    .select({ ownerUserId: workspaces.ownerUserId })
    .from(workspaces)
    .where(eq(workspaces.id, input.workspaceId))
    .limit(1);
  return workspace?.ownerUserId ?? null;
}

async function deleteDeadPushToken(token: string): Promise<void> {
  const db = await getDb();
  await db.delete(devicePushTokens).where(eq(devicePushTokens.token, token));
}

function pushData(payload: WorkspacePushPayload): Record<string, unknown> {
  if (payload.kind === "firm_chat_message") {
    return {
      type: "firm_chat_message",
      key: payload.key,
      threadId: payload.threadId,
      projectId: payload.projectId ?? null,
      messageId: payload.messageId,
    };
  }
  return {
    key: payload.key,
    kind: payload.kind,
    href: payload.href,
  };
}

export async function notifyWorkspacePush(
  workspaceId: string,
  payload: WorkspacePushPayload,
): Promise<{ sent: number; skipped: boolean }> {
  if (shouldSkipInboxTriagePush(payload.key)) {
    return { sent: 0, skipped: true };
  }

  const db = await getDb();
  const tokens = await db
    .select({
      token: devicePushTokens.token,
      platform: devicePushTokens.platform,
      bundleId: devicePushTokens.bundleId,
    })
    .from(devicePushTokens)
    .where(eq(devicePushTokens.workspaceId, workspaceId));

  if (tokens.length === 0) {
    return { sent: 0, skipped: false };
  }

  const expoTokens = tokens.filter((row) => pushRouteForToken(row.token, row.platform) === "expo");
  const apnsTokens = tokens.filter((row) => pushRouteForToken(row.token, row.platform) !== "expo");
  const data = pushData(payload);
  let sent = 0;

  if (apnsTokens.length > 0) {
    const config = apnsConfigFromEnv();
    if (!config) {
      logMissingApnsEnvOnce();
    } else {
      let jwt: string | null = null;
      try {
        jwt = apnsJwt({
          privateKey: config.privateKey,
          keyId: config.keyId,
          teamId: config.teamId,
        });
      } catch (error) {
        console.warn(
          "APNs push skipped:",
          error instanceof Error ? error.message : "could not sign provider token",
        );
      }
      if (jwt) {
        for (const row of apnsTokens) {
          const route = pushRouteForToken(row.token, row.platform);
          try {
            const result = await sendApnsAlert({
              token: row.token,
              environment: route === "apns_sandbox" ? "sandbox" : "production",
              jwt,
              bundleId:
                row.bundleId?.trim() ||
                process.env.APNS_BUNDLE_ID?.trim() ||
                "com.remondevries.firm.ios",
              alert: { title: payload.title, body: payload.body, data },
            });
            if (result.status >= 200 && result.status < 300) {
              sent += 1;
            } else if (await dropDeadApnsToken(result.status, result.reason, row.token, deleteDeadPushToken)) {
              /* token removed */
            } else {
              console.warn(
                `APNs push failed (${result.status})${result.reason ? `: ${result.reason}` : ""}`,
              );
            }
          } catch (error) {
            console.warn(
              "APNs push failed:",
              error instanceof Error ? error.message : error,
            );
          }
        }
      }
    }
  }

  if (expoTokens.length === 0) {
    return { sent, skipped: false };
  }

  const messages = expoTokens.map((row) => ({
    to: row.token,
    sound: "default",
    title: payload.title,
    body: payload.body,
    data,
  }));

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const accessToken = process.env.EXPO_ACCESS_TOKEN?.trim();
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const response = await fetch(EXPO_PUSH_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(messages),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Expo push failed (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }

  return { sent: sent + messages.length, skipped: false };
}

export async function notifyInboxTriage(
  workspaceId: string,
  payload: InboxTriageNotificationPayload,
): Promise<{ sent: number; skipped: boolean }> {
  return notifyWorkspacePush(workspaceId, payload);
}
