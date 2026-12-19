import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { BunqApiError } from "../../lib/bunq-client.js";
import {
  BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES,
  bunqPeriodicSync,
  isBunqTransactionSyncBackoffError,
} from "./bunq-transaction-sync-scheduler.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(join(HERE, path), "utf8");

describe("bunq transaction safety-net sync", () => {
  it("runs on cloud only", () => {
    assert.equal(
      bunqPeriodicSync.resolveIntervalMinutes({ CORE_REPLICATION_ROLE: "cloud" }),
      BUNQ_TRANSACTION_SYNC_DEFAULT_MINUTES,
    );
    assert.equal(
      bunqPeriodicSync.resolveIntervalMinutes({ CORE_REPLICATION_ROLE: "local" }),
      0,
    );
    assert.equal(bunqPeriodicSync.resolveIntervalMinutes({}), 0);
  });

  it("backs off on rate-limit, session and auth errors", () => {
    assert.equal(isBunqTransactionSyncBackoffError(new BunqApiError(429, "", "rate limited")), true);
    assert.equal(
      isBunqTransactionSyncBackoffError(new BunqApiError(400, "", "bunq session token is required")),
      true,
    );
    assert.equal(
      isBunqTransactionSyncBackoffError(new BunqApiError(400, "", "other", "bunq_auth_rejected")),
      true,
    );
    assert.equal(isBunqTransactionSyncBackoffError(new BunqApiError(400, "", "other")), false);
    assert.equal(isBunqTransactionSyncBackoffError(new Error("x")), false);
  });
});

describe("bunq sync wiring", () => {
  it("finance route still calls syncBankAccountFromBunq", () => {
    assert.match(
      read("../../app/finance-routes.ts"),
      /bunqBankSyncService\.syncBankAccountFromBunq\(\s*auth\.workspaceId,\s*c\.req\.param\("id"\)/,
    );
  });

  it("replication peer ingest still calls syncBankAccountFromBunq", () => {
    const routesSrc = read("../core-replication/routes.ts");
    assert.match(routesSrc, /syncBankAccountFromBunq/);
    assert.match(routesSrc, /\/internal\/core-replication\/bunq-sync/);
  });

  it("scheduler is read-only and reuses syncBankAccountFromBunq", () => {
    const src = read("bunq-transaction-sync-scheduler.ts");
    assert.match(src, /import\("\.\/bunq-sync\.js"\)/);
    assert.doesNotMatch(src, /getConnectedBunqClient/);
    assert.doesNotMatch(src, /process\.env\.BUNQ_PAYMENT_/);
    assert.doesNotMatch(src, /payment-proposal/);
  });

  it("index boots the transaction scheduler separately from the payment sweeper", () => {
    const indexSrc = read("../../index.ts");
    assert.match(indexSrc, /startBunqTransactionSyncScheduler/);
    assert.match(indexSrc, /startBunqPaymentSweeper/);
    assert.match(indexSrc, /ensureBunqMutationCallbacks/);
  });
});
