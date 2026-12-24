import { z } from "zod";

import {
  CloudflareApiError,
  forbidden,
  getAuth,
  publishProjectLive,
  requireScope,
  unauthorized,
} from "../route-deps.js";
import type { Hono } from "../route-deps.js";
import { R2_LOCATIONS } from "../../lib/cloudflare-r2.js";
import * as projectStorageService from "../../services/project-storage.js";

const setupSchema = z.object({
  source: z.enum(["cloudflare", "custom"]).default("cloudflare"),
  zoneId: z.string().trim().min(1),
  subdomain: z.string().max(200).default(""),
  customHostname: z.string().max(253).default(""),
  bucket: z.string().trim().min(1).max(63),
  location: z.enum(R2_LOCATIONS as [string, ...string[]]).nullable().default(null),
});

const serverSchema = z.object({
  hostname: z.string().trim().min(1).max(253),
  originHostname: z.string().trim().min(1).max(253),
});

const quotaSchema = z.object({
  quotaBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
});

function cloudflareErrorResponse(error: CloudflareApiError): {
  body: { error: string; code: string };
  status: 400 | 401 | 403 | 404;
} {
  const status: 400 | 401 | 403 | 404 =
    error.status === 401 || error.status === 403 || error.status === 404
      ? error.status
      : 400;
  return { body: { error: error.message, code: error.code }, status };
}

function projectIdParam(raw: string | undefined): string {
  return decodeURIComponent(raw?.trim() ?? "");
}

/** File Storage projects: R2 bucket + public hostname set up from Firm. */
export function registerProjectStorageRoutes(app: Hono) {
  app.get("/api/v1/storage/zones", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:read")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    try {
      return c.json({ zones: await projectStorageService.listStorageZones(auth.workspaceId) });
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        const { body, status } = cloudflareErrorResponse(error);
        return c.json(body, status);
      }
      throw error;
    }
  });

  app.get("/api/v1/storage/projects/:projectId", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:read")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    const projectId = projectIdParam(c.req.param("projectId"));
    try {
      const overview = await projectStorageService.getProjectStorageOverview(
        auth.workspaceId,
        projectId,
      );
      if (overview) return c.json({ configured: true, overview });
      const defaults = await projectStorageService.getProjectStorageDefaults(
        auth.workspaceId,
        projectId,
      );
      return c.json({ configured: false, defaults });
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        const { body, status } = cloudflareErrorResponse(error);
        return c.json(body, status);
      }
      throw error;
    }
  });

  /** Dry run: every setup check, nothing changes. */
  app.post("/api/v1/storage/projects/:projectId/check", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:write")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    const parsed = setupSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid storage setup", code: "bad_request" }, 400);
    }
    try {
      const plan = await projectStorageService.checkProjectStorageSetup(
        auth.workspaceId,
        projectIdParam(c.req.param("projectId")),
        { ...parsed.data, location: parsed.data.location as projectStorageService.StorageSetupInput["location"] },
      );
      return c.json({ plan });
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        const { body, status } = cloudflareErrorResponse(error);
        return c.json(body, status);
      }
      throw error;
    }
  });

  /** Create the bucket, attach the hostname and link it to the project. */
  app.post("/api/v1/storage/projects/:projectId", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:write")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    const parsed = setupSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid storage setup", code: "bad_request" }, 400);
    }
    const projectId = projectIdParam(c.req.param("projectId"));
    try {
      await projectStorageService.completeProjectStorageSetup(auth.workspaceId, projectId, {
        ...parsed.data,
        location: parsed.data.location as projectStorageService.StorageSetupInput["location"],
      });
      publishProjectLive(auth, projectId, "upsert");
      const overview = await projectStorageService.getProjectStorageOverview(
        auth.workspaceId,
        projectId,
      );
      return c.json({ configured: true, overview }, 201);
    } catch (error) {
      if (error instanceof projectStorageService.StorageSetupBlockedError) {
        return c.json(
          { error: "Storage setup is not ready", code: "storage_setup_blocked", plan: error.plan },
          409,
        );
      }
      if (error instanceof CloudflareApiError) {
        const { body, status } = cloudflareErrorResponse(error);
        return c.json(body, status);
      }
      throw error;
    }
  });

  /** Custom domains: set up the proxy site on the production server. Runs over SSH, so call the local core. */
  app.post("/api/v1/storage/server", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:write")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    const parsed = serverSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid server setup", code: "bad_request" }, 400);
    }
    try {
      return c.json(await projectStorageService.setUpStorageServer(parsed.data));
    } catch (error) {
      if (error instanceof projectStorageService.StorageServerError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      throw error;
    }
  });

  app.patch("/api/v1/storage/projects/:projectId", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:write")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    const parsed = quotaSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid quota", code: "bad_request" }, 400);
    }
    const row = await projectStorageService.updateProjectStorageQuota(
      auth.workspaceId,
      projectIdParam(c.req.param("projectId")),
      parsed.data.quotaBytes,
    );
    if (!row) return c.json({ error: "Storage not set up", code: "not_found" }, 404);
    return c.json({ storage: row });
  });

  /** Unlink only; the bucket, its files and the hostname stay on Cloudflare. */
  app.delete("/api/v1/storage/projects/:projectId", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:write")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    const removed = await projectStorageService.disconnectProjectStorage(
      auth.workspaceId,
      projectIdParam(c.req.param("projectId")),
    );
    if (!removed) return c.json({ error: "Storage not set up", code: "not_found" }, 404);
    return c.json({ ok: true });
  });
}
