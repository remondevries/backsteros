/**
 * In-process per-bank-account lock for Moneybird transaction fetch.
 * Shared by manual POST /moneybird-sync and the cloud scheduled sweeper so a
 * run never overlaps another for the same account in this process.
 */

const inFlight = new Set<string>();

export function isMoneybirdTransactionSyncInFlight(
  bankAccountId: string,
): boolean {
  return inFlight.has(bankAccountId);
}

/** Returns false when another sync already holds the lock. */
export function tryAcquireMoneybirdTransactionSyncLock(
  bankAccountId: string,
): boolean {
  const id = bankAccountId.trim();
  if (!id || inFlight.has(id)) return false;
  inFlight.add(id);
  return true;
}

export function releaseMoneybirdTransactionSyncLock(
  bankAccountId: string,
): void {
  inFlight.delete(bankAccountId.trim());
}

/** Test helper — clear all locks. */
export function resetMoneybirdTransactionSyncLocksForTests(): void {
  inFlight.clear();
}
