import { db } from "../../db/index.js";
import type { SyncEntity, SyncOperation } from "../../lib/sync-constants.js";
import type { HabitTaskSyncChange } from "../habits.js";
export type DbExecutor = Pick<typeof db, "select" | "insert" | "update" | "delete">;

export type SyncChange = {
  entity: SyncEntity;
  entity_id: string;
  operation: SyncOperation;
  payload: Record<string, unknown>;
  updated_at: number;
};

export type SyncMutation = {
  id: string;
  changes: SyncChange[];
};

export type ApplySyncChangeOptions = {
  /**
   * When applying a habit update, collects task side-effects (renames, project
   * moves, ensure) so callers can emit task sync_events.
   */
  habitTaskChangesOut?: HabitTaskSyncChange[];
  /**
   * OS-49 / OS-42: peer sync_event replay — keep the event's updated_at, skip
   * vault folder side effects, and do not invent activity / auto-timer rows
   * (those replicate as their own entities).
   */
  peerReplay?: {
    updatedAt: Date;
  };
  /**
   * Allow project channelStatus=connecting (Channel Connect twin).
   * Leader mutations and peerReplay always allow; client PowerSync must not.
   */
  allowChannelConnectStatus?: boolean;
  /**
   * PowerSync `/write` upload (and leader-first replay of those mutations).
   * Restricts email_threads / email_thread_comments client-writable fields and
   * forbids client thread inserts/deletes. Peer replication must leave this unset.
   */
  powerSyncClientUpload?: boolean;
  /**
   * Authenticated workspace user applying a PowerSync client upload (OS-210).
   * Used to stamp and enforce email_thread_comments.author_user_id.
   */
  actingUserId?: string | null;
  /**
   * Contact bound to the minting API key / JWT (OS-214) — fallback ownership
   * for contact-authored comments before author_user_id backfill.
   */
  actingContactId?: string | null;
  /** Workspace owner may moderate any task comment (OS-214). */
  actingIsWorkspaceOwner?: boolean;
};
