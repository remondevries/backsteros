/**
 * In-process per-workspace lock for Google Calendar window sync.
 * Shared by manual Sync, calendar-open, webhook, and the cloud scheduler
 * so a run never overlaps another for the same workspace in this process.
 */

const inFlight = new Set<string>();

export function isGoogleCalendarSyncInFlight(workspaceId: string): boolean {
  return inFlight.has(workspaceId);
}

/** Returns false when another sync already holds the lock. */
export function tryAcquireGoogleCalendarSyncLock(workspaceId: string): boolean {
  const id = workspaceId.trim();
  if (!id || inFlight.has(id)) return false;
  inFlight.add(id);
  return true;
}

export function releaseGoogleCalendarSyncLock(workspaceId: string): void {
  inFlight.delete(workspaceId.trim());
}

/** Test helper — clear all locks. */
export function resetGoogleCalendarSyncLocksForTests(): void {
  inFlight.clear();
}
