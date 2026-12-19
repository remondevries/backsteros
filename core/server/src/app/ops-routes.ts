import type { Context, Hono } from "hono";
import { zValidator } from "@hono/zod-validator";

import {
  createRecurringTaskSchema,
  updateRecurringTaskSchema,
} from "@backsteros/contracts";

import type { AuthContext } from "../middleware/auth.js";
import { isOwnerShellAuth, resolveAuth } from "../middleware/auth.js";
import { isOwnerAccessKeyAuth } from "../lib/api-key-cross-key-policy.js";
import { isSpacesConfigured } from "../lib/storage.js";
import { newId } from "../lib/crypto.js";
import { appendOpsLog } from "../lib/ops-log-buffer.js";
import * as opsService from "../services/ops.js";
import * as recurringTaskService from "../services/recurring-tasks.js";
import {
  buildRecurringTaskRestPayload,
  commitRestEntityWrite,
  isRestLeaderFirstWrite,
} from "../services/rest-leader-write.js";
import { recordRecurringTaskRestSyncEvent } from "../services/sync.js";
import { applyReplicationRow } from "../services/core-replication/apply.js";
import {
  acknowledgeReplicationDeadLetter,
  countOpenReplicationDeadLetters,
  listOpenReplicationDeadLetters,
  retryReplicationDeadLetterById,
} from "../services/core-replication/dead-letters.js";
import { listReplicationReconcileMismatches } from "../services/core-replication/reconcile.js";

function getAuth(c: Context): AuthContext {
  return c.get("auth");
}

async function requireOwner(c: Context): Promise<Response | null> {
  const auth = await resolveAuth(c.req.header("Authorization"));
  if (!auth) {
    return c.json({ error: "Unauthorized", code: "unauthorized" as const }, 401);
  }
  // Owner shell or a full owner Access key (Firm): Access keys have full access.
  if (!isOwnerShellAuth(auth) && !isOwnerAccessKeyAuth(auth)) {
    return c.json(
      { error: "Owner shell session required", code: "unauthorized" as const },
      401,
    );
  }

  const isOwner = await opsService.assertWorkspaceOwner(
    auth.workspaceId,
    auth.userId!,
    auth.membershipRole,
  );
  if (!isOwner) {
    return c.json({ error: "Owner only", code: "forbidden" as const }, 403);
  }

  c.set("auth", auth);
  return null;
}

/**
 * Cloud → local ordered feed facts for sync health (the same facts as the
 * token-guarded internal sync-event-pull status, minus its controls).
 */
async function readReplicationPullFacts(): Promise<{
  role: string | null;
  enabled: boolean;
  pausedForPending: boolean;
  unpushedRowCount: number;
  unpushedTables: string[];
} | null> {
  const config = await import("../services/core-replication/config.js");
  const replication = config.getCoreReplicationConfig();
  if (!replication) return null;
  try {
    const { getPendingUnpushedState } = await import(
      "../services/core-replication/pending-unpushed-state.js"
    );
    const { shouldPauseSyncEventPull } = await import(
      "../services/core-replication/pending-unpushed-policy.js"
    );
    const pending = await getPendingUnpushedState();
    config.syncPendingAckWithState(pending);
    return {
      role: replication.role ?? null,
      enabled: config.isSyncEventPullEnabled(),
      pausedForPending: shouldPauseSyncEventPull(pending, config.getPendingSyncEventPullAck()),
      unpushedRowCount: pending.unpushedRowCount,
      unpushedTables: pending.unpushedTables.slice(0, 10),
    };
  } catch {
    return null;
  }
}

export function registerOpsRoutes(app: Hono) {
  app.get("/api/v1/ops/sync-health", async (c) => {
    const denied = await requireOwner(c);
    if (denied) return denied;

    const payload = await opsService.getOpsSyncHealth(
      getAuth(c).workspaceId,
      isSpacesConfigured(),
    );
    const [replicationDeadLetterCount, replicationDeadLetters, replicationMismatches] =
      await Promise.all([
        countOpenReplicationDeadLetters(),
        listOpenReplicationDeadLetters(20),
        listReplicationReconcileMismatches(),
      ]);
    const { getAnySyncEventResyncState, getSyncEventResyncState } =
      await import("../services/core-replication/sync-event-resync.js");
    const workspaceIds = [
      getAuth(c).workspaceId,
      ...(process.env.CORE_REPLICATION_WORKSPACE_IDS?.split(",")
        .map((id) => id.trim())
        .filter(Boolean) ?? []),
    ];
    const syncEventResync =
      getAnySyncEventResyncState([...new Set(workspaceIds)]) ??
      getSyncEventResyncState(getAuth(c).workspaceId);
    const replicationPull = await readReplicationPullFacts();
    return c.json({
      ...payload,
      replicationPull,
      replicationDeadLetterCount,
      replicationDeadLetters,
      replicationMismatches,
      syncEventResync: {
        needed: syncEventResync.needed,
        status: syncEventResync.status,
        message: syncEventResync.message,
        startedAt: syncEventResync.startedAt,
        finishedAt: syncEventResync.finishedAt,
        workspaceId: syncEventResync.workspaceId,
      },
    });
  });

  app.post("/api/v1/ops/sync-event-resync", async (c) => {
    const denied = await requireOwner(c);
    if (denied) return denied;

    const { beginSyncEventResync, getSyncEventResyncState } = await import(
      "../services/core-replication/sync-event-resync.js"
    );
    const workspaceId = getAuth(c).workspaceId;
    void beginSyncEventResync(workspaceId);
    const state = getSyncEventResyncState(workspaceId);
    return c.json({
      ok: true as const,
      syncEventResync: {
        needed: state.needed,
        status: state.status,
        message: state.message,
        startedAt: state.startedAt,
        finishedAt: state.finishedAt,
        workspaceId: state.workspaceId,
      },
    });
  });

  app.post("/api/v1/ops/replication-dead-letters/:id/retry", async (c) => {
    const denied = await requireOwner(c);
    if (denied) return denied;

    const result = await retryReplicationDeadLetterById(
      c.req.param("id"),
      applyReplicationRow,
    );
    if (result.status === "not_found" || result.status === "already_resolved") {
      return c.json(
        { error: "Dead letter not found", code: "not_found" as const },
        404,
      );
    }
    return c.json({ ok: true as const, status: result.status });
  });

  app.post(
    "/api/v1/ops/replication-dead-letters/:id/acknowledge",
    async (c) => {
      const denied = await requireOwner(c);
      if (denied) return denied;

      const result = await acknowledgeReplicationDeadLetter(c.req.param("id"));
      if (result.status !== "acknowledged") {
        return c.json(
          { error: "Dead letter not found", code: "not_found" as const },
          404,
        );
      }
      return c.json({ ok: true as const, status: result.status });
    },
  );

  /** Data changes, newest first: ?limit=&before=<cursor>&entity=&operation= (no payloads). */
  app.get("/api/v1/ops/changes", async (c) => {
    const denied = await requireOwner(c);
    if (denied) return denied;

    const num = (value: string | undefined) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    };
    const text = (value: string | undefined) => value?.trim().slice(0, 64) || undefined;
    const result = await opsService.listOpsChangeEvents(getAuth(c).workspaceId, {
      limit: num(c.req.query("limit")),
      before: num(c.req.query("before")),
      entity: text(c.req.query("entity")),
      operation: text(c.req.query("operation")),
    });
    return c.json(result);
  });

  /** One data change with its payload. */
  app.get("/api/v1/ops/changes/:cursor", async (c) => {
    const denied = await requireOwner(c);
    if (denied) return denied;

    const cursor = Number(c.req.param("cursor"));
    if (!Number.isInteger(cursor) || cursor <= 0) {
      return c.json({ error: "Change not found", code: "not_found" as const }, 404);
    }
    const event = await opsService.getOpsChangeEvent(getAuth(c).workspaceId, cursor);
    if (!event) {
      return c.json({ error: "Change not found", code: "not_found" as const }, 404);
    }
    return c.json({ event });
  });

  app.get("/api/v1/ops/logs", async (c) => {
    const denied = await requireOwner(c);
    if (denied) return denied;

    const limitRaw = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
    return c.json({ logs: opsService.getOpsLogTail(limit) });
  });

  app.get("/api/v1/ops/recurring-tasks", async (c) => {
    const denied = await requireOwner(c);
    if (denied) return denied;

    const recurringTasks = await recurringTaskService.listRecurringTasks(
      getAuth(c).workspaceId,
    );
    return c.json({ recurringTasks });
  });

  app.post(
    "/api/v1/ops/recurring-tasks",
    zValidator("json", createRecurringTaskSchema),
    async (c) => {
      const denied = await requireOwner(c);
      if (denied) return denied;

      try {
        const body = c.req.valid("json");
        const auth = getAuth(c);
        if (isRestLeaderFirstWrite()) {
          const recurringTaskId = newId();
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "recurring_task",
            entityId: recurringTaskId,
            operation: "upsert",
            payload: buildRecurringTaskRestPayload(recurringTaskId, body),
          });
          const row = await recurringTaskService.getRecurringTaskById(
            auth.workspaceId,
            recurringTaskId,
          );
          if (!row || row.deletedAt) {
            return c.json(
              { error: "Recurring task create failed", code: "internal" },
              500,
            );
          }
          return c.json(recurringTaskService.toRecurringTask(row), 201);
        }
        const row = await recurringTaskService.createRecurringTask(
          auth.workspaceId,
          body,
        );
        const dbRow = await recurringTaskService.getRecurringTaskById(
          auth.workspaceId,
          row.id,
        );
        if (dbRow) {
          await recordRecurringTaskRestSyncEvent(
            auth.workspaceId,
            dbRow,
            "upsert",
          );
        }
        return c.json(row, 201);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === "PROJECT_NOT_FOUND") {
          return c.json(
            { error: "Project not found", code: "not_found" as const },
            404,
          );
        }
        if (message.startsWith("Invalid") || message.includes("Cron")) {
          return c.json(
            {
              error: message,
              code: "bad_request" as const,
              details: [{ path: "cronExpression", message }],
            },
            400,
          );
        }
        throw error;
      }
    },
  );

  app.patch(
    "/api/v1/ops/recurring-tasks/:id",
    zValidator("json", updateRecurringTaskSchema),
    async (c) => {
      const denied = await requireOwner(c);
      if (denied) return denied;

      try {
        const auth = getAuth(c);
        const recurringTaskId = c.req.param("id");
        const patch = c.req.valid("json");
        if (isRestLeaderFirstWrite()) {
          const existing = await recurringTaskService.getRecurringTaskById(
            auth.workspaceId,
            recurringTaskId,
          );
          if (!existing || existing.deletedAt) {
            return c.json(
              { error: "Recurring task not found", code: "not_found" as const },
              404,
            );
          }
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "recurring_task",
            entityId: recurringTaskId,
            operation: "upsert",
            payload: buildRecurringTaskRestPayload(recurringTaskId, patch),
          });
          const row = await recurringTaskService.getRecurringTaskById(
            auth.workspaceId,
            recurringTaskId,
          );
          if (!row || row.deletedAt) {
            return c.json(
              { error: "Recurring task not found", code: "not_found" as const },
              404,
            );
          }
          return c.json(recurringTaskService.toRecurringTask(row));
        }
        const row = await recurringTaskService.updateRecurringTask(
          auth.workspaceId,
          recurringTaskId,
          patch,
        );
        if (!row) {
          return c.json(
            { error: "Recurring task not found", code: "not_found" as const },
            404,
          );
        }
        const dbRow = await recurringTaskService.getRecurringTaskById(
          auth.workspaceId,
          recurringTaskId,
        );
        if (dbRow) {
          await recordRecurringTaskRestSyncEvent(
            auth.workspaceId,
            dbRow,
            "upsert",
          );
        }
        return c.json(row);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === "PROJECT_NOT_FOUND") {
          return c.json(
            { error: "Project not found", code: "not_found" as const },
            404,
          );
        }
        if (message.startsWith("Invalid") || message.includes("Cron")) {
          return c.json(
            {
              error: message,
              code: "bad_request" as const,
              details: [{ path: "cronExpression", message }],
            },
            400,
          );
        }
        throw error;
      }
    },
  );

  app.delete("/api/v1/ops/recurring-tasks/:id", async (c) => {
    const denied = await requireOwner(c);
    if (denied) return denied;

    const auth = getAuth(c);
    const recurringTaskId = c.req.param("id");
    if (isRestLeaderFirstWrite()) {
      const existing = await recurringTaskService.getRecurringTaskById(
        auth.workspaceId,
        recurringTaskId,
      );
      if (!existing || existing.deletedAt) {
        return c.json(
          { error: "Recurring task not found", code: "not_found" as const },
          404,
        );
      }
      await commitRestEntityWrite({
        workspaceId: auth.workspaceId,
        entity: "recurring_task",
        entityId: recurringTaskId,
        operation: "delete",
        payload: {
          id: recurringTaskId,
          deleted_at: new Date().toISOString(),
        },
      });
      return c.body(null, 204);
    }

    const deleted = await recurringTaskService.deleteRecurringTask(
      auth.workspaceId,
      recurringTaskId,
    );
    if (!deleted) {
      return c.json(
        { error: "Recurring task not found", code: "not_found" as const },
        404,
      );
    }
    await recordRecurringTaskRestSyncEvent(
      auth.workspaceId,
      deleted,
      "delete",
    );
    return c.body(null, 204);
  });

  // Seed a startup marker so the tail is never empty in a fresh process.
  appendOpsLog("info", "ops routes registered");
}
