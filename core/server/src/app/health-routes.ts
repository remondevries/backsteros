import type { Context, Hono } from "hono";

import {
  HEALTH_MAX_BATCH_BYTES,
  healthBatchHeaderSchema,
  healthRangeQuerySchema,
  healthSamplesQuerySchema,
  healthTargetsSchema,
} from "@backsteros/contracts";

import { logger } from "../lib/logger.js";
import { toApiKey } from "../lib/mappers.js";
import type { AuthContext } from "../middleware/auth.js";
import {
  canReadHealth,
  canWriteHealth,
  createHealthDeviceKey,
  findHealthDeviceKeyProject,
  isHealthOwner,
  revokeHealthDeviceKey,
} from "../services/health/access.js";
import { healthDb } from "../services/health/db.js";
import {
  bindHealthWorkspace,
  decodeBody,
  HealthIngestError,
  healthWorkspaceMatches,
  ingestHealthBatch,
} from "../services/health/ingest.js";
import {
  auditHealthRead,
  decodeCursor,
  getHealthSyncState,
  getHealthWorkout,
  listDailySummaries,
  listHealthAudit,
  listHealthSamples,
  listHealthWorkouts,
} from "../services/health/read.js";
import { getHealthTargets, setHealthTargets } from "../services/health/targets.js";
import { addDays, daysBetween, isValidDay, localDate } from "../services/health/time.js";
import { forbidden, getAuth, notFound } from "./route-helpers.js";

const BASE = "/api/v1/health";

function bad(c: Context, error: string, code = "invalid_query") {
  return c.json({ error, code }, 400);
}

function range(c: Context, maxDays: number): { from: string; to: string } | Response {
  const parsed = healthRangeQuerySchema.safeParse(c.req.query());
  if (!parsed.success) return bad(c, "from and to must be YYYY-MM-DD");
  const to = parsed.data.to ?? localDate(new Date());
  const from = parsed.data.from ?? addDays(isValidDay(to) ? to : "2000-01-01", -29);
  if (!isValidDay(from) || !isValidDay(to) || from > to) return bad(c, "Invalid date range");
  if (daysBetween(from, to) >= maxDays) return bad(c, "Date range is too long");
  return { from, to };
}

/** Never let a database error (which may quote values) reach the global logger. */
function guarded(handler: (c: Context, auth: AuthContext) => Promise<Response>) {
  return async (c: Context) => {
    const auth = getAuth(c);
    try {
      return await handler(c, auth);
    } catch (error) {
      if (error instanceof HealthIngestError) {
        return c.json(
          { error: error.message, code: error.code, index: error.index, field: error.field },
          error.status,
        );
      }
      const code = (error as { code?: unknown })?.code;
      logger.error("[health] " + c.req.method + " " + c.req.routePath + " failed code=" + (typeof code === "string" ? code : "unknown"));
      if (typeof code === "string" && code.startsWith("22")) {
        return c.json({ error: "Invalid health record", code: "invalid_record" }, 400);
      }
      return c.json({ error: "Health storage error", code: "internal_error" }, 500);
    }
  };
}

function reader(handler: (c: Context, auth: AuthContext) => Promise<Response>) {
  return guarded(async (c, auth) => {
    if (!(await canReadHealth(auth)) || !(await healthWorkspaceMatches(auth.workspaceId))) {
      return c.json(forbidden(), 403);
    }
    return handler(c, auth);
  });
}

export function registerHealthRoutes(app: Hono) {
  app.use(BASE + "/*", async (c, next) => {
    c.header("Cache-Control", "no-store, private");
    await next();
  });

  app.post(
    BASE + "/batches",
    guarded(async (c, auth) => {
      if (!canWriteHealth(auth) || !(await healthWorkspaceMatches(auth.workspaceId))) {
        return c.json(forbidden(), 403);
      }
      const idempotencyKey = c.req.header("Idempotency-Key")?.trim();
      if (!idempotencyKey || idempotencyKey.length > 200) {
        return bad(c, "Idempotency-Key header is required", "idempotency_key_required");
      }
      const declared = Number(c.req.header("Content-Length") ?? 0);
      if (declared > HEALTH_MAX_BATCH_BYTES) {
        throw new HealthIngestError(413, "payload_too_large", "Batch exceeds 1 MiB");
      }
      const raw = Buffer.from(await c.req.arrayBuffer());
      const body = decodeBody(raw, c.req.header("Content-Encoding"));
      const q = c.req.query();
      const query: Record<string, unknown> = {};
      if (q.device_id) query.device_id = q.device_id;
      if (q.type) query.type = q.type;
      if (q.month) query.month = q.month;
      if (q.backfill) query.backfill = q.backfill === "1" || q.backfill === "true";
      if (q.backfill_complete) query.backfill_complete = q.backfill_complete === "1" || q.backfill_complete === "true";
      if (!healthBatchHeaderSchema.safeParse({ kind: "batch", ...query }).success) {
        return bad(c, "Invalid batch parameters");
      }
      const started = Date.now();
      const { result, replayed } = await ingestHealthBatch({
        workspaceId: auth.workspaceId,
        apiKeyId: auth.apiKeyId,
        idempotencyKey,
        body,
        contentType: c.req.header("Content-Type"),
        query,
      });
      logger.info(
        "[health] batch records=" + result.records + " inserted=" + result.inserted +
          " duplicates=" + result.duplicates + " deleted=" + result.deleted +
          " replayed=" + replayed + " ms=" + (Date.now() - started),
      );
      if (replayed) c.header("Idempotent-Replayed", "true");
      return c.json(result);
    }),
  );

  app.get(
    BASE + "/sync-state",
    guarded(async (c, auth) => {
      if (!(canWriteHealth(auth) || (await canReadHealth(auth))) || !(await healthWorkspaceMatches(auth.workspaceId))) {
        return c.json(forbidden(), 403);
      }
      const state = await getHealthSyncState();
      await auditHealthRead(auth, { route: "sync-state", rowCount: state.types.length });
      return c.json(state);
    }),
  );

  const daily = reader(async (c, auth) => {
    const r = range(c, 3660);
    if (r instanceof Response) return r;
    const days = await listDailySummaries(r.from, r.to);
    await auditHealthRead(auth, { route: "daily", ...r, rowCount: days.length });
    return c.json({ days });
  });
  app.get(BASE + "/daily", daily);
  app.get(BASE + "/daily-summary", daily);

  app.get(
    BASE + "/targets",
    reader(async (c, auth) => {
      const targets = await getHealthTargets();
      await auditHealthRead(auth, { route: "targets", rowCount: Object.keys(targets).length });
      return c.json({ targets });
    }),
  );

  app.put(
    BASE + "/targets",
    guarded(async (c, auth) => {
      if (!(await isHealthOwner(auth)) || !(await healthWorkspaceMatches(auth.workspaceId))) {
        return c.json(forbidden(), 403);
      }
      const parsed = healthTargetsSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return bad(c, "Invalid health targets", "bad_request");
      return c.json({ targets: await setHealthTargets(parsed.data) });
    }),
  );

  app.get(
    BASE + "/workouts",
    reader(async (c, auth) => {
      const r = range(c, 366);
      if (r instanceof Response) return r;
      const result = await listHealthWorkouts(r.from, r.to);
      await auditHealthRead(auth, { route: "workouts", ...r, rowCount: result.workouts.length });
      return c.json(result);
    }),
  );

  app.get(
    BASE + "/workouts/:hkUuid",
    reader(async (c, auth) => {
      const id = c.req.param("hkUuid") ?? "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return bad(c, "Invalid workout id");
      }
      const workout = await getHealthWorkout(id);
      await auditHealthRead(auth, { route: "workout", target: id, rowCount: workout ? 1 : 0 });
      return workout ? c.json(workout) : c.json(notFound("Workout"), 404);
    }),
  );

  app.get(
    BASE + "/samples",
    reader(async (c, auth) => {
      const parsed = healthSamplesQuerySchema.safeParse(c.req.query());
      if (!parsed.success) return bad(c, "type is required and from/to must be YYYY-MM-DD");
      const r = range(c, 3660);
      if (r instanceof Response) return r;
      const cursor = parsed.data.cursor ? decodeCursor(parsed.data.cursor) : null;
      if (parsed.data.cursor && !cursor) return bad(c, "Invalid cursor");
      const result = await listHealthSamples({ type: parsed.data.type, ...r, limit: parsed.data.limit ?? 1000, cursor });
      await auditHealthRead(auth, { route: "samples", ...r, target: parsed.data.type, rowCount: result.samples.length });
      return c.json(result);
    }),
  );

  app.get(
    BASE + "/audit",
    guarded(async (c, auth) => {
      if (!(await isHealthOwner(auth)) || !(await healthWorkspaceMatches(auth.workspaceId))) {
        return c.json(forbidden(), 403);
      }
      const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 100) || 100, 1), 1000);
      return c.json({ entries: await listHealthAudit(Math.floor(limit)) });
    }),
  );

  app.post(
    BASE + "/device-keys",
    guarded(async (c, auth) => {
      if (!(await isHealthOwner(auth))) return c.json(forbidden(), 403);
      const body = (await c.req.json().catch(() => ({}))) as { name?: unknown; projectId?: unknown };
      const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 128) : "iPhone Health";
      let projectId: string | null = null;
      if (body?.projectId != null) {
        if (typeof body.projectId !== "string" || !body.projectId.trim()) {
          return bad(c, "projectId must be a project id", "bad_request");
        }
        projectId = await findHealthDeviceKeyProject(auth.workspaceId, body.projectId.trim());
        if (!projectId) return c.json(notFound("Project"), 404);
      }
      const sql = await healthDb();
      const ok = await sql.begin((tx) => bindHealthWorkspace(tx, auth.workspaceId));
      if (!ok) return c.json(forbidden(), 403);
      const { row, secret } = await createHealthDeviceKey(auth, name, projectId);
      const { notifyPeerOfEntityWrite } = await import("../services/core-replication/nudge.js");
      notifyPeerOfEntityWrite({
        workspaceId: auth.workspaceId,
        reason: "api_key",
        entity: "api_key",
        entityId: row.id,
        operation: "upsert",
      });
      c.header("Cache-Control", "no-store");
      return c.json({ apiKey: toApiKey(row), secret }, 201);
    }),
  );

  app.delete(
    BASE + "/device-keys/:id",
    guarded(async (c, auth) => {
      if (!(await isHealthOwner(auth))) return c.json(forbidden(), 403);
      const ok = await revokeHealthDeviceKey(auth, c.req.param("id") ?? "");
      return ok ? c.json({ revoked: true }) : c.json(notFound("Device key"), 404);
    }),
  );
}
