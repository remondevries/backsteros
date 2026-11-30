/**
 * In-process per-bank-account lock for bunq transaction fetch (OS-166 path).
 * Shared by manual POST /bunq-sync and the cloud scheduled sweeper so a run
 * never overlaps another for the same account in this process.
 */

const inFlight = new Set<string>();

export function isBunqTransactionSyncInFlight(bankAccountId: string): boolean {
  return inFlight.has(bankAccountId);
}

/** Returns false when another sync already holds the lock. */
export function tryAcquireBunqTransactionSyncLock(
  bankAccountId: string,
): boolean {
  const id = bankAccountId.trim();
  if (!id || inFlight.has(id)) return false;
  inFlight.add(id);
  return true;
}

export function releaseBunqTransactionSyncLock(bankAccountId: string): void {
  inFlight.delete(bankAccountId.trim());
}

/** Test helper — clear all locks. */
export function resetBunqTransactionSyncLocksForTests(): void {
  inFlight.clear();
}
