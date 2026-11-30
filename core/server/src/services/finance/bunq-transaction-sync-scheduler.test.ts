import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { BunqBankAccountSyncResult } from "@backsteros/contracts";

import { BunqApiError } from "../../lib/bunq-client.js";
import {
  BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES,
  BUNQ_TRANSACTION_SYNC_INTERVAL_ENV,
  bunqTransactionSyncIntervalMs,
  computeBunqTransactionSyncBackoffMs,
  configureBunqTransactionSyncSchedulerForTests,
  getLastScheduledBunqTransactionSyncAtForTests,
  isBunqTransactionSyncBackoffError,
  isCloudCoreForBunqTransactionSync,
  resetBunqTransactionSyncSchedulerForTests,
  resolveBunqTransactionSyncIntervalMinutes,
  runBunqTransactionSyncTick,
  startBunqTransactionSyncScheduler,
  stopBunqTransactionSyncScheduler,
  syncOneBunqTransactionTarget,
} from "./bunq-transaction-sync-scheduler.js";
import {
  resetBunqTransactionSyncLocksForTests,
  tryAcquireBunqTransactionSyncLock,
  releaseBunqTransactionSyncLock,
} from "./bunq-transaction-sync-lock.js";

const HERE = dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  resetBunqTransactionSyncSchedulerForTests();
  resetBunqTransactionSyncLocksForTests();
});

function silentLog() {
  return {
    info() {},
    warn() {},
    error() {},
  };
}

describe("bunq transaction sync scheduler gating", () => {
  it("never runs when CORE_REPLICATION_ROLE=local", () => {
    assert.equal(
      isCloudCoreForBunqTransactionSync({ CORE_REPLICATION_ROLE: "local" }),
      false,
    );
    assert.equal(
      resolveBunqTransactionSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "local",
        [BUNQ_TRANSACTION_SYNC_INTERVAL_ENV]: "30",
      }),
      0,
    );
    assert.equal(
      bunqTransactionSyncIntervalMs({
        CORE_REPLICATION_ROLE: "local",
        [BUNQ_TRANSACTION_SYNC_INTERVAL_ENV]: "30",
      }),
      0,
    );
    const stop = startBunqTransactionSyncScheduler({
      CORE_REPLICATION_ROLE: "local",
      [BUNQ_TRANSACTION_SYNC_INTERVAL_ENV]: "30",
    });
    stop();
    // start must be a no-op (no started timer) when local
    stopBunqTransactionSyncScheduler();
  });

  it("never runs when CORE_REPLICATION_ROLE is unset (Mac / standalone)", () => {
    assert.equal(isCloudCoreForBunqTransactionSync({}), false);
    assert.equal(resolveBunqTransactionSyncIntervalMinutes({}), 0);
  });

  it("defaults to 30 minutes on cloud when env unset", () => {
    assert.equal(
      resolveBunqTransactionSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
      }),
      BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES,
    );
    assert.equal(
      bunqTransactionSyncIntervalMs({ CORE_REPLICATION_ROLE: "cloud" }),
      BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES * 60_000,
    );
  });

  it("treats interval 0 as off on cloud", () => {
    configureBunqTransactionSyncSchedulerForTests({ log: silentLog() });
    assert.equal(
      resolveBunqTransactionSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
        [BUNQ_TRANSACTION_SYNC_INTERVAL_ENV]: "0",
      }),
      0,
    );
    const stop = startBunqTransactionSyncScheduler({
      CORE_REPLICATION_ROLE: "cloud",
      [BUNQ_TRANSACTION_SYNC_INTERVAL_ENV]: "0",
    });
    stop();
  });

  it("treats invalid interval as off", () => {
    configureBunqTransactionSyncSchedulerForTests({ log: silentLog() });
    assert.equal(
      resolveBunqTransactionSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
        [BUNQ_TRANSACTION_SYNC_INTERVAL_ENV]: "nope",
      }),
      0,
    );
    startBunqTransactionSyncScheduler({
      CORE_REPLICATION_ROLE: "cloud",
      [BUNQ_TRANSACTION_SYNC_INTERVAL_ENV]: "nope",
    })();
  });
});

describe("bunq transaction sync overlap + backoff", () => {
  it("skips when a sync lock is already held (manual overlap)", async () => {
    const accountId = "ba_locked";
    assert.equal(tryAcquireBunqTransactionSyncLock(accountId), true);
    let syncCalls = 0;
    configureBunqTransactionSyncSchedulerForTests({
      syncImpl: async () => {
        syncCalls += 1;
        return null;
      },
      log: silentLog(),
      random: () => 0,
    });
    const outcome = await syncOneBunqTransactionTarget({
      workspaceId: "ws_1",
      bankAccountId: accountId,
    });
    assert.equal(outcome, "skipped_busy");
    assert.equal(syncCalls, 0);
    releaseBunqTransactionSyncLock(accountId);
  });

  it("skips when syncImpl reports sync_in_progress", async () => {
    configureBunqTransactionSyncSchedulerForTests({
      syncImpl: async () => {
        throw new BunqApiError(
          409,
          "",
          "bunq sync already in progress for this account",
          "sync_in_progress",
        );
      },
      log: silentLog(),
      random: () => 0,
    });
    const outcome = await syncOneBunqTransactionTarget({
      workspaceId: "ws_1",
      bankAccountId: "ba_busy",
    });
    assert.equal(outcome, "skipped_busy");
  });

  it("backs off on rate-limit errors and skips until expiry", async () => {
    let now = 1_000_000;
    let calls = 0;
    configureBunqTransactionSyncSchedulerForTests({
      now: () => now,
      random: () => 0,
      log: silentLog(),
      syncImpl: async () => {
        calls += 1;
        throw new BunqApiError(429, "", "rate limited", "bunq_api_error");
      },
    });
    assert.equal(isBunqTransactionSyncBackoffError(
      new BunqApiError(429, "", "rate limited"),
    ), true);
    assert.equal(
      await syncOneBunqTransactionTarget({
        workspaceId: "ws_1",
        bankAccountId: "ba_rl",
      }),
      "failed",
    );
    assert.equal(calls, 1);
    const backoff = computeBunqTransactionSyncBackoffMs(1);
    now += backoff - 1;
    assert.equal(
      await syncOneBunqTransactionTarget({
        workspaceId: "ws_1",
        bankAccountId: "ba_rl",
      }),
      "skipped_backoff",
    );
    assert.equal(calls, 1);
  });

  it("backs off on session errors", () => {
    assert.equal(
      isBunqTransactionSyncBackoffError(
        new BunqApiError(400, "", "bunq session token is required"),
      ),
      true,
    );
    assert.equal(
      isBunqTransactionSyncBackoffError(
        new BunqApiError(400, "", "other", "bunq_auth_rejected"),
      ),
      true,
    );
  });

  it("records last scheduled sync time in-process after success", async () => {
    const result: BunqBankAccountSyncResult = {
      bankAccountId: "ba_ok",
      fetched: 2,
      inserted: 1,
      duplicates: 1,
      monetaryAccountCount: 1,
      lastSyncedAt: "2026-11-30T12:00:00.000Z",
    };
    configureBunqTransactionSyncSchedulerForTests({
      random: () => 0,
      log: silentLog(),
      listTargetsImpl: async () => [
        { workspaceId: "ws_1", bankAccountId: "ba_ok" },
      ],
      syncImpl: async () => result,
    });
    const summary = await runBunqTransactionSyncTick();
    assert.deepEqual(summary, { synced: 1, skipped: 0, failed: 0 });
    assert.equal(
      getLastScheduledBunqTransactionSyncAtForTests("ba_ok"),
      "2026-11-30T12:00:00.000Z",
    );
  });

  it("logs failures without throwing from a tick", async () => {
    configureBunqTransactionSyncSchedulerForTests({
      random: () => 0,
      log: silentLog(),
      listTargetsImpl: async () => [
        { workspaceId: "ws_1", bankAccountId: "ba_fail" },
      ],
      syncImpl: async () => {
        throw new Error("boom");
      },
    });
    const summary = await runBunqTransactionSyncTick();
    assert.equal(summary.failed, 1);
    assert.equal(summary.synced, 0);
  });
});

describe("manual bunq sync path unchanged (same function)", () => {
  it("finance route still calls syncBankAccountFromBunq", () => {
    const routeSrc = readFileSync(
      join(HERE, "../../app/finance-routes.ts"),
      "utf8",
    );
    assert.match(
      routeSrc,
      /bunqBankSyncService\.syncBankAccountFromBunq\(\s*auth\.workspaceId,\s*c\.req\.param\("id"\)/,
    );
  });

  it("replication peer ingest still calls syncBankAccountFromBunq", () => {
    const routesSrc = readFileSync(
      join(HERE, "../core-replication/routes.ts"),
      "utf8",
    );
    assert.match(routesSrc, /syncBankAccountFromBunq/);
    assert.match(routesSrc, /\/internal\/core-replication\/bunq-sync/);
  });

  it("scheduler reuses syncBankAccountFromBunq (no duplicated bunq client logic)", () => {
    const src = readFileSync(
      join(HERE, "bunq-transaction-sync-scheduler.ts"),
      "utf8",
    );
    assert.match(src, /import\("\.\/bunq-sync\.js"\)/);
    assert.match(src, /syncBankAccountFromBunq/);
    assert.doesNotMatch(src, /getConnectedBunqClient/);
    assert.doesNotMatch(src, /listAllPayments/);
    // Payment flags may appear in comments; code must not read them.
    assert.doesNotMatch(src, /process\.env\.BUNQ_PAYMENT_/);
    assert.doesNotMatch(src, /isBunqPaymentProposalsEnabled/);
    assert.doesNotMatch(src, /payment-proposal/);
    assert.doesNotMatch(src, /startBunqPaymentSweeper/);
  });

  it("index boots the transaction scheduler separately from the payment sweeper", () => {
    const indexSrc = readFileSync(join(HERE, "../../index.ts"), "utf8");
    assert.match(indexSrc, /startBunqTransactionSyncScheduler/);
    assert.match(indexSrc, /startBunqPaymentSweeper/);
  });
});
