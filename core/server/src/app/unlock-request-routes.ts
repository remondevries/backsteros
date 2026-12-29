/**
 * OS-223: 1Password unlock requests approved from Firm.
 */
import type { Context, Hono } from "hono";
import {
  createUnlockRequestInputSchema,
  resolveUnlockRequestsInputSchema,
  unlockRequestResultInputSchema,
  unlockRequestStatusSchema,
} from "@backsteros/contracts";

import {
  canApproveUnlock,
  canReportUnlock,
  canRequestUnlock,
} from "../lib/unlock-request-auth.js";
import * as unlockRequests from "../services/unlock-requests.js";
import { forbidden, getAuth } from "./route-helpers.js";

function errorResponse(c: Context, error: unknown, fallback: string) {
  const status =
    error && typeof error === "object" && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  const message = error instanceof Error ? error.message : fallback;
  if (status === 403) return c.json({ error: message, code: "forbidden" }, 403);
  if (status === 404) return c.json({ error: message, code: "not_found" }, 404);
  if (status === 409) return c.json({ error: message, code: "conflict" }, 409);
  if (status === 400) return c.json({ error: message, code: "bad_request" }, 400);
  console.error("unlock request failed:", message);
  return c.json({ error: fallback, code: "internal_error" }, 500);
}

function badRequest(c: Context, error: string) {
  return c.json({ error, code: "bad_request" }, 400);
}

async function readJson(c: Context, fallback?: unknown): Promise<unknown> {
  try {
    const text = await c.req.text();
    if (!text.trim()) return fallback;
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function registerUnlockRequestRoutes(app: Hono) {
  app.post("/api/v1/unlock-requests", async (c) => {
    const auth = getAuth(c);
    if (!canRequestUnlock(auth)) return c.json(forbidden(), 403);
    const parsed = createUnlockRequestInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return badRequest(c, "Invalid unlock request payload");
    try {
      const result = await unlockRequests.createUnlockRequest(auth.workspaceId, {
        ...parsed.data,
        apiKeyId: auth.apiKeyId ?? null,
        apiKeyName: auth.apiKeyName ?? null,
        contactId: auth.contactId ?? null,
      });
      return c.json(result, result.deduped ? 200 : 201);
    } catch (error) {
      return errorResponse(c, error, "Could not create unlock request");
    }
  });

  app.get("/api/v1/unlock-requests", async (c) => {
    const auth = getAuth(c);
    if (!canRequestUnlock(auth)) return c.json(forbidden(), 403);
    const statusRaw = c.req.query("status")?.trim() || "active";
    const parsedStatus =
      statusRaw === "active" ? null : unlockRequestStatusSchema.safeParse(statusRaw);
    if (parsedStatus && !parsedStatus.success) {
      return badRequest(c, "Invalid status");
    }
    try {
      const list = await unlockRequests.listUnlockRequests(auth.workspaceId, {
        status: parsedStatus?.data ?? "active",
        machine: c.req.query("machine")?.trim() || undefined,
      });
      return c.json({ unlockRequests: list });
    } catch (error) {
      return errorResponse(c, error, "Could not list unlock requests");
    }
  });

  app.post("/api/v1/unlock-requests/resolve-all", async (c) => {
    const auth = getAuth(c);
    if (!canReportUnlock(auth)) return c.json(forbidden(), 403);
    const parsed = resolveUnlockRequestsInputSchema.safeParse(await readJson(c, {}));
    if (!parsed.success) return badRequest(c, "Invalid resolve payload");
    try {
      return c.json(
        await unlockRequests.resolveAllUnlockRequests(auth.workspaceId, parsed.data),
      );
    } catch (error) {
      return errorResponse(c, error, "Could not resolve unlock requests");
    }
  });

  app.post("/api/v1/unlock-requests/:id/approve", async (c) => {
    const auth = getAuth(c);
    if (!canApproveUnlock(auth)) return c.json(forbidden(), 403);
    try {
      const unlockRequest = await unlockRequests.approveUnlockRequest(
        auth.workspaceId,
        c.req.param("id"),
      );
      return c.json({ unlockRequest });
    } catch (error) {
      return errorResponse(c, error, "Could not approve unlock request");
    }
  });

  app.post("/api/v1/unlock-requests/:id/result", async (c) => {
    const auth = getAuth(c);
    if (!canReportUnlock(auth)) return c.json(forbidden(), 403);
    const parsed = unlockRequestResultInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return badRequest(c, "Invalid unlock result payload");
    try {
      const unlockRequest = await unlockRequests.reportUnlockRequestResult(
        auth.workspaceId,
        c.req.param("id"),
        parsed.data,
      );
      return c.json({ unlockRequest });
    } catch (error) {
      return errorResponse(c, error, "Could not report unlock result");
    }
  });
}
