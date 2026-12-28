/**
 * Workspace API-key device push tokens for Firm.
 * The owner-shell routes stay on PUT/DELETE /api/v1/devices/push-token.
 */
import type { Context, Hono } from "hono";
import {
  deleteDevicePushTokenSchema,
  upsertDevicePushTokenSchema,
} from "@backsteros/contracts";

import * as pushInboxTriageService from "../services/push-inbox-triage.js";
import { can, forbidden, getAuth, isAgentPersonaAuth } from "./route-helpers.js";

function canRegisterDevicePush(auth: ReturnType<typeof getAuth>): boolean {
  if (isAgentPersonaAuth(auth)) return false;
  return can(auth, "chat:write") || can(auth, "settings:write") || can(auth, "chat:read");
}

export function registerDevicePushRoutes(app: Hono) {
  const upsert = async (c: Context) => {
    const auth = getAuth(c);
    if (!canRegisterDevicePush(auth)) return c.json(forbidden(), 403);
    const body = upsertDevicePushTokenSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json({ error: "Invalid push token payload", code: "bad_request" }, 400);
    }
    const userId = await pushInboxTriageService.resolveDevicePushUserId({
      workspaceId: auth.workspaceId,
      userId: auth.userId,
    });
    if (!userId) {
      return c.json({ error: "Workspace owner is missing", code: "bad_request" }, 400);
    }
    try {
      await pushInboxTriageService.upsertDevicePushToken({
        workspaceId: auth.workspaceId,
        userId,
        platform: body.data.platform,
        token: body.data.token,
        deviceName: body.data.deviceName,
        bundleId: body.data.bundleId,
      });
      return c.json({ ok: true as const });
    } catch (error) {
      if (error instanceof Error && error.message === "PUSH_TOKEN_REQUIRED") {
        return c.json({ error: "Token required", code: "bad_request" }, 400);
      }
      throw error;
    }
  };

  app.post("/api/v1/device-push-tokens", upsert);
  app.put("/api/v1/device-push-tokens", upsert);

  app.delete("/api/v1/device-push-tokens", async (c) => {
    const auth = getAuth(c);
    if (!canRegisterDevicePush(auth)) return c.json(forbidden(), 403);
    const body = deleteDevicePushTokenSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json({ error: "Invalid push token payload", code: "bad_request" }, 400);
    }
    await pushInboxTriageService.deleteWorkspaceDevicePushToken({
      workspaceId: auth.workspaceId,
      token: body.data.token,
    });
    return c.json({ ok: true as const });
  });
}
