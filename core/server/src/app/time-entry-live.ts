import { notifyPeerOfEntityWrite } from "../services/core-replication/nudge.js";
import { publishWorkspaceUpdatedFromSyncEvent } from "../services/core-replication/sync-event-live-publish.js";
import type { TimeEntryRow } from "../services/time-entries/index.js";

/** Refresh open task feeds and the other core after tracked time changed. */
export function announceTimeEntryWrite(entry: TimeEntryRow): void {
  const operation = entry.deletedAt ? "delete" : "upsert";
  const isTask = entry.entityType === "task";
  if (isTask) {
    publishWorkspaceUpdatedFromSyncEvent(entry.workspaceId, {
      entity: "task_activity",
      entityId: entry.id,
      operation,
      payload: { task_id: entry.entityId },
    });
  }
  notifyPeerOfEntityWrite({
    workspaceId: entry.workspaceId,
    reason: "rest",
    entity: "time_entry",
    entityId: entry.id,
    ...(isTask ? { taskId: entry.entityId } : {}),
    operation,
  });
}
