/**
 * Desktop policy for OS-82 sync-event pull pause/prompt. Mirrors the server's
 * `hasPendingUnpushedState`: only local rows not yet pushed pause the ordered
 * pull. Open dead letters and local-only rows are id forks on specific rows;
 * they are shown in the summary but never freeze the whole feed.
 *
 * "Pull anyway" acknowledges only the shown unpushed count; more unpushed
 * rows re-pause. Pull resumes automatically once unpushed rows clear.
 */

export type SyncEventPullPendingState = {
  unpushedRowCount: number;
  openDeadLetterCount: number;
  localOnlyRowCount: number;
  unpushedTables?: string[];
};

export type SyncEventPullPendingAck = {
  unpushedRowCount: number;
  openDeadLetterCount: number;
  localOnlyRowCount: number;
};

export function hasSyncEventPullPendingState(
  state: SyncEventPullPendingState,
): boolean {
  return state.unpushedRowCount > 0;
}

export function toSyncEventPullPendingAck(
  state: SyncEventPullPendingState,
): SyncEventPullPendingAck {
  return {
    unpushedRowCount: state.unpushedRowCount,
    openDeadLetterCount: state.openDeadLetterCount,
    localOnlyRowCount: state.localOnlyRowCount,
  };
}

export function isSyncEventPullPendingCoveredByAck(
  state: SyncEventPullPendingState,
  ack: SyncEventPullPendingAck | null,
): boolean {
  if (!ack) return false;
  return state.unpushedRowCount <= ack.unpushedRowCount;
}

/** Pause ordered pull until Remon acknowledges the shown pending snapshot. */
export function shouldPauseSyncEventPullForPendingState(
  state: SyncEventPullPendingState,
  ack: SyncEventPullPendingAck | null,
): boolean {
  if (!hasSyncEventPullPendingState(state)) return false;
  return !isSyncEventPullPendingCoveredByAck(state, ack);
}

export function formatSyncEventPullPendingSummary(
  state: SyncEventPullPendingState,
): string {
  const tables =
    state.unpushedTables && state.unpushedTables.length > 0
      ? ` tables=${state.unpushedTables.join(",")}`
      : "";
  return `unpushed=${state.unpushedRowCount} deadLetters=${state.openDeadLetterCount} localOnly=${state.localOnlyRowCount}${tables}`;
}
