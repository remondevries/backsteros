/**
 * Per-bank-account sync gates (see {@link createSyncGate}). Shared by manual
 * Finance → Sync, provider callbacks / webhooks and the safety-net scheduler,
 * so runs never overlap and a trigger that lands mid-run becomes one rerun.
 */

import { createSyncGate } from "../integration-sync/sync-gate.js";

export const bunqTransactionSyncGate = createSyncGate();
export const moneybirdTransactionSyncGate = createSyncGate();
