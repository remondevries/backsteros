import { and, eq } from "drizzle-orm";

import type { PowerSyncOp, SyncEntity, SyncOperation } from "../../lib/sync-constants.js";
import { db } from "../../db/index.js";
import { mutationReceipts } from "../../db/schema.js";
import type { SyncChange } from "./types.js";
import type { HabitTaskSyncChange } from "../habits.js";
import { applySyncChange } from "./apply-sync-change.js";
import { recordSyncEvent } from "./rest-sync-events.js";
import {
  appendHabitDerivedTaskSyncEvents,
  appendMeetingDerivedCrmActivitySyncEvents,
} from "./derived-events.js";
import { POWERSYNC_SKIPPABLE_ERRORS } from "./payload-mappers.js";
import { isWorkspaceOwnerUserId } from "../../lib/workspace-owner.js";
import {
  canWritePowerSyncTable,
  POWERSYNC_SCOPE_DENIED,
} from "../../lib/powersync-table-scopes.js";
import { sanitizePowerSyncEmailUpload } from "./powersync-email-upload.js";
import { sanitizePowerSyncTaskCommentUpload } from "./powersync-task-comment-upload.js";

function sanitizePowerSyncClientUpload(
  entry: Parameters<typeof sanitizePowerSyncEmailUpload>[0],
) {
  const email = sanitizePowerSyncEmailUpload(entry);
  if (!email.ok) return email;
  return sanitizePowerSyncTaskCommentUpload(email.entry);
}

function mapPowerSyncTable(table: string): SyncEntity | null {
  switch (table) {
    case "projects":
      return "project";
    case "tasks":
      return "task";
    case "documents":
      return "document";
    case "areas":
      return "area";
    case "organizations":
      return "organization";
    case "contacts":
      return "contact";
    case "letters":
      return "letter";
    case "workspace_settings":
      return "workspace_setting";
    case "bank_accounts":
      return "bank_account";
    case "financial_categories":
      return "financial_category";
    case "financial_goals":
      return "financial_goal";
    case "financial_recurrings":
      return "financial_recurring";
    case "cashflow_planner_entries":
      return "cashflow_planner_entry";
    case "habits":
      return "habit";
    case "meetings":
      return "meeting";
    case "task_comments":
      return "task_comment";
    case "contact_relationships":
      return "contact_relationship";
    case "crm_relationship_labels":
      return "crm_relationship_label";
    case "crm_groups":
      return "crm_group";
    case "crm_group_members":
      return "crm_group_member";
    case "crm_activities":
      return "crm_activity";
    case "task_labels":
      return "task_label";
    case "email_threads":
      return "email_thread";
    case "email_thread_comments":
      return "email_thread_comment";
    default:
      return null;
  }
}

function mapPowerSyncOp(op: PowerSyncOp): SyncOperation {
  if (op === "DELETE") return "delete";
  if (op === "PUT") return "upsert";
  return "patch";
}

export type PowerSyncSkippedChange = {
  table: string;
  id: string;
  op: string;
  reason: string;
};

export async function applyPowerSyncBatch(input: {
  workspaceId: string;
  deviceId: string;
  mutationId: string;
  /** Authenticated user applying the upload (OS-210 comment ownership). */
  actingUserId?: string | null;
  /** Contact from JWT / API key (OS-214 contact-authored fallback). */
  actingContactId?: string | null;
  /** Scopes from API-key-minted JWT (OS-214 review) — empty = unrestricted. */
  actingScopes?: readonly string[] | null;
  batch: Array<{
    table: string;
    op: PowerSyncOp;
    id: string;
    data?: Record<string, unknown>;
  }>;
}): Promise<{
  ok: true;
  duplicate: boolean;
  skipped: PowerSyncSkippedChange[];
}> {
  const { shouldForwardMutationsToLeader, commitMutationsLeaderFirst } =
    await import("../core-replication/leader-mutations.js");

  const skipped: PowerSyncSkippedChange[] = [];
  const actingUserId = input.actingUserId?.trim() || null;
  const actingContactId = input.actingContactId?.trim() || null;
  const actingScopes = input.actingScopes ?? null;
  const actingIsWorkspaceOwner = await isWorkspaceOwnerUserId(
    input.workspaceId,
    actingUserId,
  );

  const changes: Array<{
    entity: SyncEntity;
    entityId: string;
    operation: SyncOperation;
    payload: Record<string, unknown>;
    eventMutationId: string;
    powerSyncClientUpload?: boolean;
    actingUserId?: string | null;
    actingContactId?: string | null;
    actingIsWorkspaceOwner?: boolean;
  }> = [];

  for (const [index, entry] of input.batch.entries()) {
    if (!canWritePowerSyncTable(entry.table, actingScopes)) {
      console.warn(
        `[powersync] skipping ${entry.op} ${entry.table}/${entry.id}: ${POWERSYNC_SCOPE_DENIED}`,
      );
      skipped.push({
        table: entry.table,
        id: entry.id,
        op: entry.op,
        reason: POWERSYNC_SCOPE_DENIED,
      });
      continue;
    }
    const sanitized = sanitizePowerSyncClientUpload(entry);
    if (!sanitized.ok) {
      console.warn(
        `[powersync] skipping ${entry.op} ${entry.table}/${entry.id}: ${sanitized.skipReason}`,
      );
      skipped.push({
        table: entry.table,
        id: entry.id,
        op: entry.op,
        reason: sanitized.skipReason,
      });
      continue;
    }
    const safeEntry = sanitized.entry;
    const entity = mapPowerSyncTable(safeEntry.table);
    if (!entity) continue;
    const operation = mapPowerSyncOp(safeEntry.op);
    let payload = safeEntry.data ?? {};
    // Strip before leader-first forward too — local apply path also strips.
    if (
      entity === "contact" &&
      operation !== "delete" &&
      payload &&
      ("portal_password_hash" in payload || "portalPasswordHash" in payload)
    ) {
      const {
        portal_password_hash: _snakeHash,
        portalPasswordHash: _camelHash,
        ...rest
      } = payload as Record<string, unknown>;
      payload = rest;
    }
    changes.push({
      entity,
      entityId: safeEntry.id,
      operation: operation === "patch" ? "upsert" : operation,
      payload: operation === "delete" ? payload : { ...payload, id: safeEntry.id },
      eventMutationId: `${input.mutationId}:${index}`,
      powerSyncClientUpload: true,
      actingUserId,
      actingContactId,
      actingIsWorkspaceOwner,
    });
  }

  if (shouldForwardMutationsToLeader()) {
    const claimReceipt = async () => {
      const [parentReceipt] = await db
        .insert(mutationReceipts)
        .values({
          workspaceId: input.workspaceId,
          mutationId: input.mutationId,
          deviceId: input.deviceId,
          result: { accepted: false, source: "powersync_leader_first_pending" },
        })
        .onConflictDoNothing()
        .returning({ mutationId: mutationReceipts.mutationId });
      return parentReceipt ?? null;
    };

    let parentReceipt = await claimReceipt();
    if (!parentReceipt) {
      const [existing] = await db
        .select({
          mutationId: mutationReceipts.mutationId,
          result: mutationReceipts.result,
        })
        .from(mutationReceipts)
        .where(
          and(
            eq(mutationReceipts.workspaceId, input.workspaceId),
            eq(mutationReceipts.mutationId, input.mutationId),
          ),
        )
        .limit(1);
      const accepted =
        existing?.result &&
        typeof existing.result === "object" &&
        (existing.result as { accepted?: unknown }).accepted === true;
      if (accepted) {
        return { ok: true as const, duplicate: true, skipped: [] };
      }
      // Prior attempt claimed the id but never finished applying — drop the
      // claim so PowerSync can retry without a silent ACK-and-wipe.
      await db
        .delete(mutationReceipts)
        .where(
          and(
            eq(mutationReceipts.workspaceId, input.workspaceId),
            eq(mutationReceipts.mutationId, input.mutationId),
          ),
        );
      parentReceipt = await claimReceipt();
      if (!parentReceipt) {
        // Concurrent upload of the same mutation id (flush + auto-upload).
        // Wait briefly for the winner to accept instead of failing the queue.
        for (let attempt = 0; attempt < 6; attempt++) {
          await new Promise((resolve) =>
            setTimeout(resolve, 40 * (attempt + 1)),
          );
          const [raced] = await db
            .select({ result: mutationReceipts.result })
            .from(mutationReceipts)
            .where(
              and(
                eq(mutationReceipts.workspaceId, input.workspaceId),
                eq(mutationReceipts.mutationId, input.mutationId),
              ),
            )
            .limit(1);
          if (
            raced?.result &&
            typeof raced.result === "object" &&
            (raced.result as { accepted?: unknown }).accepted === true
          ) {
            return { ok: true as const, duplicate: true, skipped: [] };
          }
          parentReceipt = await claimReceipt();
          if (parentReceipt) break;
        }
        if (!parentReceipt) {
          throw new Error("POWERSYNC_MUTATION_CLAIM_RACE");
        }
      }
    }

    try {
      const leaderResult = await commitMutationsLeaderFirst({
        workspaceId: input.workspaceId,
        mutationId: input.mutationId,
        deviceId: input.deviceId,
        changes,
      });
      await db
        .update(mutationReceipts)
        .set({ result: { accepted: true, source: "powersync_leader_first" } })
        .where(
          and(
            eq(mutationReceipts.workspaceId, input.workspaceId),
            eq(mutationReceipts.mutationId, input.mutationId),
          ),
        );
      // local_fallback already pushed tables + nudged inside commitMutationsLeaderFirst.
      if (leaderResult.source !== "local_fallback" && changes[0]) {
        const { notifyPeerOfEntityWrite } = await import(
          "../core-replication/nudge.js"
        );
        const { publishWorkspaceUpdatedFromSyncEvent } = await import(
          "../core-replication/sync-event-live-publish.js"
        );
        const first = changes[0];
        const taskIdFromPayload =
          typeof first.payload.task_id === "string"
            ? first.payload.task_id
            : typeof first.payload.taskId === "string"
              ? first.payload.taskId
              : null;
        // Wake open shells on this core (desktop) before the peer round-trip.
        publishWorkspaceUpdatedFromSyncEvent(input.workspaceId, {
          entity: first.entity,
          entityId: first.entityId,
          operation: first.operation,
          payload: first.payload,
        });
        notifyPeerOfEntityWrite({
          workspaceId: input.workspaceId,
          reason: "powersync",
          entity: first.entity,
          entityId: first.entityId,
          taskId: taskIdFromPayload,
          operation: first.operation === "delete" ? "delete" : "upsert",
        });
      }
      const leaderSkipped = Array.isArray(leaderResult.skipped)
        ? leaderResult.skipped
        : [];
      if (changes.some((change) => change.entity === "email_thread")) {
        const { invalidateAgentMailMessageListCache } = await import(
          "../../lib/agentmail-message-list-cache.js"
        );
        invalidateAgentMailMessageListCache(input.workspaceId);
      }
      return {
        ok: true as const,
        duplicate: false,
        skipped: [...skipped, ...leaderSkipped],
      };
    } catch (error) {
      await db
        .delete(mutationReceipts)
        .where(
          and(
            eq(mutationReceipts.workspaceId, input.workspaceId),
            eq(mutationReceipts.mutationId, input.mutationId),
          ),
        );
      throw error;
    }
  }

  let duplicate = false;
  await db.transaction(async (tx) => {
    const [receipt] = await tx
      .insert(mutationReceipts)
      .values({
        workspaceId: input.workspaceId,
        mutationId: input.mutationId,
        deviceId: input.deviceId,
      })
      .onConflictDoNothing()
      .returning({ mutationId: mutationReceipts.mutationId });
    if (!receipt) {
      duplicate = true;
      return;
    }

    for (const [index, entry] of input.batch.entries()) {
      if (!canWritePowerSyncTable(entry.table, actingScopes)) {
        // Already recorded in the pre-pass skipped list when building changes.
        continue;
      }
      const sanitized = sanitizePowerSyncClientUpload(entry);
      if (!sanitized.ok) {
        // Already recorded in the pre-pass skipped list when building changes.
        continue;
      }
      const safeEntry = sanitized.entry;
      const entity = mapPowerSyncTable(safeEntry.table);
      if (!entity) continue;
      const operation = mapPowerSyncOp(safeEntry.op);
      let payload = safeEntry.data ?? {};
      // Never accept portal password hashes from the PowerSync client — REST
      // `portalPassword` is the only write path for credentials.
      if (
        entity === "contact" &&
        operation !== "delete" &&
        payload &&
        ("portal_password_hash" in payload || "portalPasswordHash" in payload)
      ) {
        const {
          portal_password_hash: _snakeHash,
          portalPasswordHash: _camelHash,
          ...rest
        } = payload as Record<string, unknown>;
        payload = rest;
      }
      const change: SyncChange = {
        entity,
        entity_id: safeEntry.id,
        operation,
        payload:
          operation === "delete" ? payload : { ...payload, id: safeEntry.id },
        updated_at: Date.now(),
      };
      try {
        const habitTaskChangesOut: HabitTaskSyncChange[] = [];
        await applySyncChange(input.workspaceId, change, tx, {
          habitTaskChangesOut,
          powerSyncClientUpload: true,
          actingUserId,
          actingContactId,
          actingIsWorkspaceOwner,
        });
        const eventMutationId = `${input.mutationId}:${index}`;
        await recordSyncEvent({
          workspaceId: input.workspaceId,
          mutationId: eventMutationId,
          deviceId: input.deviceId,
          entity,
          entityId: safeEntry.id,
          operation: operation === "patch" ? "upsert" : operation,
          payload: change.payload,
        }, tx);
        if (entity === "meeting") {
          await appendMeetingDerivedCrmActivitySyncEvents(
            input.workspaceId,
            safeEntry.id,
            eventMutationId,
            input.deviceId,
            tx,
          );
        }
        if (entity === "habit") {
          await appendHabitDerivedTaskSyncEvents(
            input.workspaceId,
            eventMutationId,
            input.deviceId,
            tx,
            habitTaskChangesOut,
          );
        }
        continue;
      } catch (error) {
        // PowerSync retries 4xx/5xx forever — skip permanent validation failures.
        if (
          error instanceof Error &&
          POWERSYNC_SKIPPABLE_ERRORS.has(error.message)
        ) {
          console.warn(
            `[powersync] skipping ${safeEntry.op} ${safeEntry.table}/${safeEntry.id}: ${error.message}`,
          );
          const { appendOpsLog } = await import("../../lib/ops-log-buffer.js");
          appendOpsLog(
            "warn",
            "powersync skipped permanent validation error",
            `${safeEntry.op} ${safeEntry.table}/${safeEntry.id}: ${error.message}`,
          );
          skipped.push({
            table: safeEntry.table,
            id: safeEntry.id,
            op: safeEntry.op,
            reason: error.message,
          });
          continue;
        }
        throw error;
      }
    }
    await tx
      .update(mutationReceipts)
      .set({ result: { accepted: true } })
      .where(and(
        eq(mutationReceipts.workspaceId, input.workspaceId),
        eq(mutationReceipts.mutationId, input.mutationId),
      ));
  });

  if (
    !duplicate &&
    changes.some((change) => change.entity === "email_thread")
  ) {
    const { invalidateAgentMailMessageListCache } = await import(
      "../../lib/agentmail-message-list-cache.js"
    );
    invalidateAgentMailMessageListCache(input.workspaceId);
  }

  return { ok: true as const, duplicate, skipped };
}
