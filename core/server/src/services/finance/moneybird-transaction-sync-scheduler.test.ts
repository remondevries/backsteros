import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { MoneybirdBankAccountSyncResult } from "@backsteros/contracts";

import { MoneybirdApiError } from "../../lib/moneybird-client.js";
import {
  KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS,
  MONEYBIRD_TRANSACTION_SYNC_DEFAULT_MINUTES,
  MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV,
  computeMoneybirdTransactionSyncBackoffMs,
  configureMoneybirdTransactionSyncSchedulerForTests,
  getLastScheduledMoneybirdTransactionSyncAtForTests,
  isCloudCoreForMoneybirdTransactionSync,
  isMoneybirdTransactionSyncBackoffError,
  moneybirdTransactionSyncIntervalMs,
  resetMoneybirdTransactionSyncSchedulerForTests,
  resolveMoneybirdTransactionSyncIntervalMinutes,
  runMoneybirdTransactionSyncTick,
  startMoneybirdTransactionSyncScheduler,
  stopMoneybirdTransactionSyncScheduler,
  syncOneMoneybirdTransactionTarget,
} from "./moneybird-transaction-sync-scheduler.js";
import {
  releaseMoneybirdTransactionSyncLock,
  resetMoneybirdTransactionSyncLocksForTests,
  tryAcquireMoneybirdTransactionSyncLock,
} from "./moneybird-transaction-sync-lock.js";

const HERE = dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  resetMoneybirdTransactionSyncSchedulerForTests();
  resetMoneybirdTransactionSyncLocksForTests();
});

function silentLog() {
  return {
    info() {},
    warn() {},
    error() {},
  };
}

describe("moneybird transaction sync scheduler gating", () => {
  it("never runs when CORE_REPLICATION_ROLE=local", () => {
    assert.equal(
      isCloudCoreForMoneybirdTransactionSync({ CORE_REPLICATION_ROLE: "local" }),
      false,
    );
    assert.equal(
      resolveMoneybirdTransactionSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "local",
        [MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV]: "30",
      }),
      0,
    );
    assert.equal(
      moneybirdTransactionSyncIntervalMs({
        CORE_REPLICATION_ROLE: "local",
        [MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV]: "30",
      }),
      0,
    );
    const stop = startMoneybirdTransactionSyncScheduler({
      CORE_REPLICATION_ROLE: "local",
      [MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV]: "30",
    });
    stop();
    stopMoneybirdTransactionSyncScheduler();
  });

  it("never runs when CORE_REPLICATION_ROLE is unset (Mac / standalone)", () => {
    assert.equal(isCloudCoreForMoneybirdTransactionSync({}), false);
    assert.equal(resolveMoneybirdTransactionSyncIntervalMinutes({}), 0);
  });

  it("defaults to 30 minutes on cloud when env unset", () => {
    assert.equal(
      resolveMoneybirdTransactionSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
      }),
      MONEYBIRD_TRANSACTION_SYNC_DEFAULT_MINUTES,
    );
    assert.equal(
      moneybirdTransactionSyncIntervalMs({ CORE_REPLICATION_ROLE: "cloud" }),
      MONEYBIRD_TRANSACTION_SYNC_DEFAULT_MINUTES * 60_000,
    );
  });

  it("treats interval 0 as off on cloud", () => {
    configureMoneybirdTransactionSyncSchedulerForTests({ log: silentLog() });
    assert.equal(
      resolveMoneybirdTransactionSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
        [MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV]: "0",
      }),
      0,
    );
    const stop = startMoneybirdTransactionSyncScheduler({
      CORE_REPLICATION_ROLE: "cloud",
      [MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV]: "0",
    });
    stop();
  });

  it("treats invalid interval as off", () => {
    configureMoneybirdTransactionSyncSchedulerForTests({ log: silentLog() });
    assert.equal(
      resolveMoneybirdTransactionSyncIntervalMinutes({
        CORE_REPLICATION_ROLE: "cloud",
        [MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV]: "nope",
      }),
      0,
    );
    startMoneybirdTransactionSyncScheduler({
      CORE_REPLICATION_ROLE: "cloud",
      [MONEYBIRD_TRANSACTION_SYNC_INTERVAL_ENV]: "nope",
    })();
  });
});

describe("moneybird known business account coverage", () => {
  it("covers Business Moneybird / Adyen, BTW-spaarrekening, and ING Business with exact ids", () => {
    assert.equal(KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS.length, 3);
    assert.deepEqual(KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS[0], {
      bankAccountId: "Tebe0FmpVjcn8MAXQXDPf",
      ibanOrMask: "NL97ADYB1000071116",
      moneybirdFinancialAccountId: "497155704542463902",
    });
    assert.deepEqual(KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS[1], {
      bankAccountId: "SiEVxUJa-Nl13LwNWYELo",
      ibanOrMask: "NL85ADYB1000070653",
      moneybirdFinancialAccountId: "497155928550802773",
    });
    assert.deepEqual(KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS[2], {
      bankAccountId: "dgflA0At7owxrb6ENu_LF",
      ibanOrMask: "NL80INGB0008304884",
      moneybirdFinancialAccountId: "246474404306880387",
    });
  });
});

describe("moneybird transaction sync overlap + backoff", () => {
  it("skips when a sync lock is already held (manual overlap)", async () => {
    const accountId = "ba_locked";
    assert.equal(tryAcquireMoneybirdTransactionSyncLock(accountId), true);
    let syncCalls = 0;
    configureMoneybirdTransactionSyncSchedulerForTests({
      syncImpl: async () => {
        syncCalls += 1;
        return null;
      },
      log: silentLog(),
      random: () => 0,
    });
    const outcome = await syncOneMoneybirdTransactionTarget({
      workspaceId: "ws_1",
      bankAccountId: accountId,
    });
    assert.equal(outcome, "skipped_busy");
    assert.equal(syncCalls, 0);
    releaseMoneybirdTransactionSyncLock(accountId);
  });

  it("skips when syncImpl reports sync_in_progress", async () => {
    configureMoneybirdTransactionSyncSchedulerForTests({
      syncImpl: async () => {
        throw new MoneybirdApiError(
          409,
          "",
          "Moneybird sync already in progress for this account",
          "sync_in_progress",
        );
      },
      log: silentLog(),
      random: () => 0,
    });
    const outcome = await syncOneMoneybirdTransactionTarget({
      workspaceId: "ws_1",
      bankAccountId: "ba_busy",
    });
    assert.equal(outcome, "skipped_busy");
  });

  it("backs off on rate-limit errors and skips until expiry", async () => {
    let now = 1_000_000;
    let calls = 0;
    configureMoneybirdTransactionSyncSchedulerForTests({
      now: () => now,
      random: () => 0,
      log: silentLog(),
      syncImpl: async () => {
        calls += 1;
        throw new MoneybirdApiError(429, "", "rate limited");
      },
    });
    assert.equal(
      isMoneybirdTransactionSyncBackoffError(
        new MoneybirdApiError(429, "", "rate limited"),
      ),
      true,
    );
    assert.equal(
      await syncOneMoneybirdTransactionTarget({
        workspaceId: "ws_1",
        bankAccountId: "ba_rl",
      }),
      "failed",
    );
    assert.equal(calls, 1);
    const backoff = computeMoneybirdTransactionSyncBackoffMs(1);
    now += backoff - 1;
    assert.equal(
      await syncOneMoneybirdTransactionTarget({
        workspaceId: "ws_1",
        bankAccountId: "ba_rl",
      }),
      "skipped_backoff",
    );
    assert.equal(calls, 1);
  });

  it("records last scheduled sync time in-process after success", async () => {
    const result: MoneybirdBankAccountSyncResult = {
      bankAccountId: "Tebe0FmpVjcn8MAXQXDPf",
      moneybirdFinancialAccountId: "497155704542463902",
      fetched: 2,
      inserted: 1,
      updated: 0,
      removed: 0,
      duplicates: 1,
      lastSyncedAt: "2026-12-11T12:00:00.000Z",
    };
    configureMoneybirdTransactionSyncSchedulerForTests({
      random: () => 0,
      log: silentLog(),
      listTargetsImpl: async () => [
        { workspaceId: "ws_1", bankAccountId: "Tebe0FmpVjcn8MAXQXDPf" },
        { workspaceId: "ws_1", bankAccountId: "dgflA0At7owxrb6ENu_LF" },
      ],
      syncImpl: async (_ws, bankAccountId) =>
        bankAccountId === "Tebe0FmpVjcn8MAXQXDPf"
          ? result
          : {
              ...result,
              bankAccountId: "dgflA0At7owxrb6ENu_LF",
              moneybirdFinancialAccountId: "246474404306880387",
            },
    });
    const summary = await runMoneybirdTransactionSyncTick();
    assert.deepEqual(summary, { synced: 2, skipped: 0, failed: 0 });
    assert.equal(
      getLastScheduledMoneybirdTransactionSyncAtForTests("Tebe0FmpVjcn8MAXQXDPf"),
      "2026-12-11T12:00:00.000Z",
    );
  });

  it("logs failures without throwing from a tick", async () => {
    configureMoneybirdTransactionSyncSchedulerForTests({
      random: () => 0,
      log: silentLog(),
      listTargetsImpl: async () => [
        { workspaceId: "ws_1", bankAccountId: "ba_fail" },
      ],
      syncImpl: async () => {
        throw new Error("boom");
      },
    });
    const summary = await runMoneybirdTransactionSyncTick();
    assert.equal(summary.failed, 1);
    assert.equal(summary.synced, 0);
  });
});

describe("manual moneybird sync path + boot wiring", () => {
  it("finance route still calls syncBankAccountFromMoneybird", () => {
    const routeSrc = readFileSync(
      join(HERE, "../../app/finance-routes.ts"),
      "utf8",
    );
    assert.match(
      routeSrc,
      /moneybirdBankSyncService\.syncBankAccountFromMoneybird\(\s*auth\.workspaceId,\s*c\.req\.param\("id"\)/,
    );
  });

  it("scheduler reuses syncBankAccountFromMoneybird (no duplicated Moneybird client logic)", () => {
    const src = readFileSync(
      join(HERE, "moneybird-transaction-sync-scheduler.ts"),
      "utf8",
    );
    assert.match(src, /import\("\.\/moneybird-sync\.js"\)/);
    assert.match(src, /syncBankAccountFromMoneybird/);
    assert.doesNotMatch(src, /new MoneybirdClient/);
    assert.doesNotMatch(src, /listFinancialMutationSyncIds/);
  });

  it("index boots the Moneybird scheduler without removing the bunq scheduler", () => {
    const indexSrc = readFileSync(join(HERE, "../../index.ts"), "utf8");
    assert.match(indexSrc, /startMoneybirdTransactionSyncScheduler/);
    assert.match(indexSrc, /startBunqTransactionSyncScheduler/);
    assert.match(indexSrc, /startBunqPaymentSweeper/);
  });

  it("moneybird-sync acquires the shared lock", () => {
    const src = readFileSync(join(HERE, "moneybird-sync.ts"), "utf8");
    assert.match(src, /tryAcquireMoneybirdTransactionSyncLock/);
    assert.match(src, /releaseMoneybirdTransactionSyncLock/);
    assert.match(src, /sync_in_progress/);
  });
});
