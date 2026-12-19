import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MoneybirdApiError } from "../../lib/moneybird-client.js";
import {
  isMoneybirdFinancialStatementAction,
  MONEYBIRD_FINANCE_WEBHOOK_EVENTS,
} from "./moneybird-statement-webhook.js";
import {
  KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS,
  MONEYBIRD_TRANSACTION_SYNC_DEFAULT_MINUTES,
  isMoneybirdTransactionSyncBackoffError,
  moneybirdPeriodicSync,
} from "./moneybird-transaction-sync-scheduler.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(join(HERE, path), "utf8");

describe("moneybird transaction safety-net sync", () => {
  it("runs on cloud only", () => {
    assert.equal(
      moneybirdPeriodicSync.resolveIntervalMinutes({ CORE_REPLICATION_ROLE: "cloud" }),
      MONEYBIRD_TRANSACTION_SYNC_DEFAULT_MINUTES,
    );
    assert.equal(
      moneybirdPeriodicSync.resolveIntervalMinutes({ CORE_REPLICATION_ROLE: "local" }),
      0,
    );
  });

  it("backs off on rate-limit and auth errors", () => {
    assert.equal(
      isMoneybirdTransactionSyncBackoffError(new MoneybirdApiError(429, "", "rate limited")),
      true,
    );
    assert.equal(
      isMoneybirdTransactionSyncBackoffError(new MoneybirdApiError(401, "", "unauthorized")),
      true,
    );
    assert.equal(
      isMoneybirdTransactionSyncBackoffError(new MoneybirdApiError(400, "", "bad")),
      false,
    );
  });

  it("covers Business Moneybird / Adyen, BTW-spaarrekening, and ING Business with exact ids", () => {
    assert.deepEqual(
      KNOWN_MONEYBIRD_FINANCIAL_ACCOUNT_LINKS.map((row) => [
        row.bankAccountId,
        row.moneybirdFinancialAccountId,
      ]),
      [
        ["Tebe0FmpVjcn8MAXQXDPf", "497155704542463902"],
        ["SiEVxUJa-Nl13LwNWYELo", "497155928550802773"],
        ["dgflA0At7owxrb6ENu_LF", "246474404306880387"],
      ],
    );
  });
});

describe("moneybird instant webhook", () => {
  it("treats financial_statement_* events as the new-transactions signal", () => {
    for (const event of MONEYBIRD_FINANCE_WEBHOOK_EVENTS) {
      assert.equal(isMoneybirdFinancialStatementAction(event), true);
    }
    assert.equal(isMoneybirdFinancialStatementAction("sales_invoice_send_manually"), false);
    assert.equal(isMoneybirdFinancialStatementAction(undefined), false);
  });

  it("webhook route runs the statement handler before invoice handlers", () => {
    const src = read("../../app/settings-routes.ts");
    assert.match(
      src,
      /handleMoneybirdFinancialStatementWebhook\(payload\)[\s\S]*?handleMoneybirdManualSendWebhook\(payload\)/,
    );
  });
});

describe("moneybird sync wiring", () => {
  it("finance route still calls syncBankAccountFromMoneybird", () => {
    assert.match(
      read("../../app/finance-routes.ts"),
      /moneybirdBankSyncService\.syncBankAccountFromMoneybird\(\s*auth\.workspaceId,\s*c\.req\.param\("id"\)/,
    );
  });

  it("moneybird-sync runs through the shared gate", () => {
    const src = read("moneybird-sync.ts");
    assert.match(src, /moneybirdTransactionSyncGate\.run\(bankAccountId/);
  });

  it("index boots the Moneybird and bunq schedulers", () => {
    const indexSrc = read("../../index.ts");
    assert.match(indexSrc, /startMoneybirdTransactionSyncScheduler/);
    assert.match(indexSrc, /startBunqTransactionSyncScheduler/);
  });
});
