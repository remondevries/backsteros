import type { Context, Hono, Next } from "hono";
import { zValidator } from "@hono/zod-validator";
import { jwtVerify } from "jose";
import { z } from "zod";

import type { AuthContext } from "../middleware/auth.js";
import { resolveAuth } from "../middleware/auth.js";
import { resolveActingUserId } from "../lib/acting-user.js";
import {
  canMintPowerSyncToken,
  getPowerSyncAudience,
  getPowerSyncUrl,
  signPowerSyncToken,
} from "../lib/powersync-auth.js";
import {
  POWERSYNC_OPS,
  POWERSYNC_TABLES,
  SYNC_ENTITIES,
  SYNC_OPERATIONS,
  SYNC_SCHEMA_VERSION,
} from "../lib/sync-constants.js";
import * as syncService from "../services/sync.js";

const syncChangeSchema = z.object({
  entity: z.enum(SYNC_ENTITIES),
  entity_id: z.string(),
  operation: z.enum(SYNC_OPERATIONS),
  payload: z.record(z.unknown()),
  updated_at: z.number().int(),
});

const syncPushSchema = z.object({
  schema_version: z.number().int(),
  device_id: z.string().min(1),
  mutations: z
    .array(
      z.object({
        id: z.string().min(1),
        changes: z.array(syncChangeSchema).min(1),
      }),
    )
    .min(1)
    .max(100),
});

const powerSyncWriteSchema = z.object({
  device_id: z.string().min(1),
  mutation_id: z.string().min(1),
  batch: z
    .array(
      z.object({
        table: z.enum(POWERSYNC_TABLES),
        op: z.enum(POWERSYNC_OPS),
        id: z.string(),
        data: z.record(z.unknown()).optional(),
      }),
    )
    .min(1)
    .max(500),
});

function unauthorized() {
  return { error: "Unauthorized", code: "unauthorized" as const };
}

function powerSyncSubject(auth: AuthContext): string {
  return auth.clerkUserId || auth.userId || "local_shell";
}

async function withOwnerShellAuth(c: Context, next: Next) {
  const authorization = c.req.header("Authorization");
  if (!authorization) {
    console.warn(
      "[powersync/token] missing Authorization header",
      c.req.header("Origin") ?? "(no origin)",
    );
  }
  const auth = await resolveAuth(authorization);
  if (!canMintPowerSyncToken(auth)) {
    return c.json(unauthorized(), 401);
  }
  c.set("auth", auth!);
  await next();
}

function getBearerToken(authorization: string | undefined): string | null {
  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }
  return authorization.slice("Bearer ".length).trim();
}

async function withOwnerShellOrPowerSyncAuth(c: Context, next: Next) {
  const header = c.req.header("Authorization");
  const token = getBearerToken(header);
  const secret = process.env.POWERSYNC_JWT_SECRET;

  if (token && secret) {
    try {
      const verified = await jwtVerify(token, new TextEncoder().encode(secret), {
        audience: getPowerSyncAudience(),
      });
      if (
        typeof verified.payload.sub === "string" &&
        typeof verified.payload.workspace_id === "string"
      ) {
        const jwtUserId =
          typeof verified.payload.user_id === "string" &&
          verified.payload.user_id.trim()
            ? verified.payload.user_id.trim()
            : null;
        const jwtContactId =
          typeof verified.payload.contact_id === "string" &&
          verified.payload.contact_id.trim()
            ? verified.payload.contact_id.trim()
            : null;
        const jwtScopes = Array.isArray(verified.payload.scopes)
          ? verified.payload.scopes.filter(
              (scope): scope is string =>
                typeof scope === "string" && scope.trim().length > 0,
            )
          : [];
        c.set("auth", {
          kind: "powersync",
          userId: jwtUserId,
          clerkUserId: verified.payload.sub,
          apiKeyId: null,
          contactId: jwtContactId,
          workspaceId: verified.payload.workspace_id,
          membershipRole: "member",
          scopes: jwtScopes as AuthContext["scopes"],
        } satisfies AuthContext);
        await next();
        return;
      }
    } catch {
      // fall through to local-shell auth
    }
  }

  const auth = await resolveAuth(header);
  if (canMintPowerSyncToken(auth)) {
    c.set("auth", auth!);
    await next();
    return;
  }

  return c.json(unauthorized(), 401);
}

function getAuth(c: Context): AuthContext {
  return c.get("auth");
}

export function registerSyncRoutes(app: Hono) {
  app.use("/api/v1/sync/*", withOwnerShellAuth);
  app.get("/api/v1/powersync/token", withOwnerShellAuth);
  app.post("/api/v1/powersync/write", withOwnerShellOrPowerSyncAuth);

  // ---------------------------------------------------------------------------
  // DEAD — legacy Linear-style cursor sync (bootstrap / pull / push).
  // Kept for storage-health probes. Do not build new clients against these.
  // Active client upload path: POST /api/v1/powersync/write.
  // ---------------------------------------------------------------------------

  /** @deprecated DEAD — legacy sync. Storage-health only. Prefer PowerSync. */
  app.post("/api/v1/sync/bootstrap", async (c) => {
    const payload = await syncService.bootstrapSync(getAuth(c).workspaceId);
    return c.json(payload);
  });

  /** @deprecated DEAD — legacy sync. Storage-health only. Prefer PowerSync. */
  app.get("/api/v1/sync/pull", async (c) => {
    const cursor = Number(c.req.query("cursor") ?? "0");
    if (!Number.isFinite(cursor) || cursor < 0) {
      return c.json({ error: "Invalid cursor", code: "bad_request" }, 400);
    }

    const payload = await syncService.pullSync(getAuth(c).workspaceId, cursor);
    return c.json(payload);
  });

  /** @deprecated DEAD — legacy sync. Storage-health only. Prefer PowerSync. */
  app.post(
    "/api/v1/sync/push",
    zValidator("json", syncPushSchema),
    async (c) => {
      const body = c.req.valid("json");
      if (body.schema_version !== SYNC_SCHEMA_VERSION) {
        return c.json(
          { error: "Unsupported schema version", code: "unsupported_schema" },
          400,
        );
      }

      try {
        const result = await syncService.pushSyncMutations({
          workspaceId: getAuth(c).workspaceId,
          deviceId: body.device_id,
          mutations: body.mutations,
        });
        return c.json(result);
      } catch (error) {
        if (error instanceof Error && error.message === "PROJECT_KEY_EXISTS") {
          return c.json(
            { error: "Project key already exists", code: "project_key_exists" },
            400,
          );
        }
        if (error instanceof Error && error.message === "PROJECT_NOT_FOUND") {
          return c.json({ error: "Project not found", code: "not_found" }, 404);
        }
        throw error;
      }
    },
  );

  app.get("/api/v1/powersync/token", async (c) => {
    const auth = getAuth(c);
    const endpoint = getPowerSyncUrl({
      origin: c.req.header("origin"),
      host: c.req.header("host"),
    });
    if (!endpoint) {
      return c.json(
        { error: "PowerSync is not configured", code: "powersync_unconfigured" },
        503,
      );
    }

    // OS-213/214: JWT user_id must be the acting user (agent actor), never the
    // minting owner Remon when an agent/service key requests the token.
    // contact_id preserves contact-fallback ownership on /powersync/write.
    const actingUserId = await resolveActingUserId(auth);
    const token = await signPowerSyncToken(
      powerSyncSubject(auth),
      auth.workspaceId,
      {
        userId: actingUserId,
        contactId: auth.contactId,
        // API key mints carry scopes so /write cannot exceed the key.
        scopes: auth.kind === "api_key" ? auth.scopes : null,
      },
    );
    return c.json({
      endpoint,
      token,
      audience: getPowerSyncAudience(),
    });
  });

  app.post(
    "/api/v1/powersync/write",
    zValidator("json", powerSyncWriteSchema),
    async (c) => {
      const body = c.req.valid("json");

      try {
        const auth = getAuth(c);
        const actingUserId = await resolveActingUserId(auth);
        const result = await syncService.applyPowerSyncBatch({
          workspaceId: auth.workspaceId,
          deviceId: body.device_id,
          mutationId: body.mutation_id,
          actingUserId,
          actingContactId: auth.contactId,
          actingScopes: auth.scopes,
          batch: body.batch,
        });
        return c.json({
          ok: true,
          duplicate: result.duplicate,
          skipped: result.skipped,
        });
      } catch (error) {
        if (error instanceof Error && error.message === "PROJECT_KEY_EXISTS") {
          return c.json(
            { error: "Project key already exists", code: "project_key_exists" },
            400,
          );
        }
        if (error instanceof Error && error.message === "PROJECT_NOT_FOUND") {
          return c.json({ error: "Project not found", code: "not_found" }, 404);
        }
        // Transient claim/ordering races — keep the upload queue retrying.
        if (
          error instanceof Error &&
          (error.message === "POWERSYNC_MUTATION_CLAIM_RACE" ||
            error.message === "GROUP_NOT_FOUND" ||
            error.message === "SUBJECT_NOT_FOUND")
        ) {
          return c.json(
            {
              error: error.message,
              code: "powersync_retry",
            },
            503,
          );
        }
        console.error(
          "[powersync/write] batch failed",
          error instanceof Error ? error.message : error,
        );
        throw error;
      }
    },
  );
}
