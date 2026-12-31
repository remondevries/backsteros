/**
 * Bidirectional core wake so writes reach the peer without waiting for the
 * periodic replication tick.
 *
 * - Cloud write → push tables to local + nudge local (sync_events pull + table pull)
 * - Local write → push tables to cloud + nudge cloud (table pull; sync_events
 *   already landed via leader mutation when healthy)
 * - local_fallback also pushes before/with the nudge (see leader-mutations)
 *
 * Contacts / organizations rely on table-twin catch-up (no workspace SSE), so
 * the writer-side push is what makes portal↔desktop feel instant both ways.
 */
import {
  publishChatTyping,
  publishChatUpdated,
} from "../../lib/chat-events.js";
import { appendOpsLog } from "../../lib/ops-log-buffer.js";
import {
  cloudShouldSkipPeerVaultPull,
  pullVaultMarkdownFromPeer,
  syncDocumentMetadataFromStorageKey,
} from "../vault-document-metadata.js";
import { getCoreReplicationConfig } from "./config.js";
import { replicatedTablesForEntity } from "./entity-tables.js";
import { publishWorkspaceUpdatedFromSyncEvent } from "./sync-event-live-publish.js";
import { pullPeerSyncEvents } from "./sync-event-replication.js";
import { pullTable, scheduleTableReplicationPush } from "./worker.js";

const NUDGE_TIMEOUT_MS = 8_000;

export type ReplicationNudgeInput = {
  workspaceId: string;
  reason?: string;
  entity?: string;
  entityId?: string;
  /** Parent task id — required for task_comment SSE (entityId is the comment). */
  taskId?: string | null;
  storageKey?: string | null;
  contentVersion?: number | null;
  operation?: "upsert" | "delete";
  projectId?: string | null;
};

/**
 * Chatwoot webhooks write on cloud-core; desktop SSE is on local-core.
 * After the twin pull, wake open Chat shells the same way in-process
 * publishChatUpdated does on the writer.
 */
export function publishChatLiveFromNudge(input: ReplicationNudgeInput): void {
  const entity = input.entity?.trim() ?? "";
  if (entity !== "chat_conversation" && entity !== "chat_message") return;
  const conversationId = input.entityId?.trim();
  const workspaceId = input.workspaceId.trim();
  if (!conversationId || !workspaceId) return;
  const reason = (input.reason ?? "").toLowerCase();
  if (reason.includes("typing_on") || reason.includes("typing_off")) {
    publishChatTyping({
      workspaceId,
      conversationId,
      typing: reason.includes("typing_on"),
    });
    return;
  }
  const kind =
    entity === "chat_message" || reason.includes("message")
      ? "message"
      : "conversation";
  publishChatUpdated({
    workspaceId,
    conversationId,
    messageId: null,
    kind,
  });
}

/** Burst window: writes after the first one within it share one trailing wake. */
export const NUDGE_COALESCE_MS = 150;

/**
 * Plain entity writes (no storage key / task / content version) are
 * coalesced per workspace + entity: the first write wakes the peer at once,
 * later writes inside the window collapse into one trailing wake. A peer
 * wake pulls the whole sync_events feed and every mapped table, so a
 * 100-row bank import used to cost 100 wakes; now it costs two. Document and
 * comment nudges stay exact (the peer needs each storage key / task id).
 */
export function createNudgeCoalescer(
  send: (input: ReplicationNudgeInput) => void,
  windowMs = NUDGE_COALESCE_MS,
): (input: ReplicationNudgeInput) => void {
  const bursts = new Map<string, { trailing: ReplicationNudgeInput | null }>();
  return (input) => {
    const exact =
      Boolean(input.storageKey?.trim()) ||
      Boolean(input.taskId?.trim()) ||
      input.contentVersion != null;
    if (exact) {
      send(input);
      return;
    }
    const key = `${input.workspaceId.trim()}:${input.entity?.trim() || "document"}`;
    const burst = bursts.get(key);
    if (burst) {
      // No entity id on the trailing wake: the peer's sync_events pull
      // publishes SSE for every row it lands.
      burst.trailing = {
        ...input,
        entityId: undefined,
        reason: `${input.reason ?? "write"}:coalesced`,
      };
      return;
    }
    const opened = { trailing: null as ReplicationNudgeInput | null };
    bursts.set(key, opened);
    const timer = setTimeout(() => {
      bursts.delete(key);
      if (opened.trailing) send(opened.trailing);
    }, windowMs);
    timer.unref?.();
    send(input);
  };
}

const coalescedNudge = createNudgeCoalescer((input) => sendPeerNudge(input));

/**
 * Fire-and-forget wake of the replication peer after an entity write on this
 * core. Also pushes mapped table twins so metadata (contacts, organizations, …)
 * reaches the peer even if the peer’s pull is delayed. No-op when replication
 * is unset. Peer offline: warn only.
 */
export function notifyPeerOfEntityWrite(input: ReplicationNudgeInput): void {
  if (!getCoreReplicationConfig()) return;
  if (!input.workspaceId.trim()) return;
  coalescedNudge(input);
}

function sendPeerNudge(input: ReplicationNudgeInput): void {
  const config = getCoreReplicationConfig();
  if (!config) return;
  const workspaceId = input.workspaceId.trim();

  const entity = input.entity?.trim() || "document";
  const tables = replicatedTablesForEntity(entity);
  if (tables.length > 0) {
    scheduleTableReplicationPush(
      tables,
      input.reason ?? `nudge:${entity}`,
    );
  }

  void (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), NUDGE_TIMEOUT_MS);
    try {
      const response = await fetch(
        `${config.peerUrl}/internal/core-replication/nudge`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.secret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workspace_id: workspaceId,
            reason: input.reason ?? entity,
            entity,
            entity_id: input.entityId ?? null,
            task_id: input.taskId ?? null,
            storage_key: input.storageKey ?? null,
            content_version: input.contentVersion ?? null,
            operation: input.operation ?? "upsert",
            project_id: input.projectId ?? null,
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        appendOpsLog(
          "warn",
          "replication nudge peer error",
          `${response.status} ${body.slice(0, 200)}`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendOpsLog("warn", "replication nudge peer unreachable", message);
    } finally {
      clearTimeout(timer);
    }
  })();
}

/** @deprecated Prefer {@link notifyPeerOfEntityWrite}. */
export const notifyPeerOfDocumentWrite = notifyPeerOfEntityWrite;

/** @deprecated Prefer {@link notifyPeerOfEntityWrite} (bidirectional). */
export const notifyReplicaOfCloudWrite = notifyPeerOfEntityWrite;

/**
 * Peer wake handler — works on both roles:
 * - local: pull ordered sync_events from cloud, then vault / tables
 * - cloud: pull vault / tables from local (sync_events already leader-owned)
 * Then publish workspace SSE for open shells on this core.
 */
export async function handleReplicationNudge(
  input: ReplicationNudgeInput,
): Promise<{ ok: true; role: string }> {
  const config = getCoreReplicationConfig();
  if (!config) {
    return { ok: true, role: "disabled" };
  }

  if (config.role === "local") {
    await pullPeerSyncEvents();
  }

  const storageKey = input.storageKey?.trim().replace(/\\/g, "/") || null;
  const operation = input.operation === "delete" ? "delete" : "upsert";

  if (
    storageKey &&
    operation !== "delete" &&
    !(await cloudShouldSkipPeerVaultPull(storageKey))
  ) {
    const pulled = await pullVaultMarkdownFromPeer(storageKey);
    if (pulled) {
      await syncDocumentMetadataFromStorageKey(input.workspaceId, storageKey);
    }
  }

  // Metadata entities (CRM groups, contacts, organizations, …) use table-twin
  // catch-up. Pull immediately so cloud/local don't wait for the 15s tick.
  const tables = replicatedTablesForEntity(input.entity);
  for (const table of tables) {
    try {
      await pullTable(table);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendOpsLog(
        "warn",
        "replication nudge table pull failed",
        `${table}: ${message}`,
      );
    }
  }

  if (input.entityId?.trim()) {
    publishWorkspaceUpdatedFromSyncEvent(input.workspaceId, {
      entity: input.entity?.trim() || "document",
      entityId: input.entityId.trim(),
      operation,
      payload: {
        project_id: input.projectId ?? null,
        content_version: input.contentVersion ?? null,
        storage_key: storageKey,
        // task_comment SSE maps to parent task; entityId alone is the comment id.
        task_id: input.taskId?.trim() || null,
      },
    });
  }

  publishChatLiveFromNudge(input);

  appendOpsLog(
    "info",
    "replication nudge handled",
    `${config.role} ${input.entity ?? "document"} ${input.entityId ?? ""}`,
  );

  return { ok: true, role: config.role };
}
