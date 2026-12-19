import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, describe, it } from "node:test";

import {
  authorizeMoneybirdWebhook,
  matchMoneybirdWebhook,
  verifyMoneybirdWebhookSignature,
  verifyMoneybirdWebhookToken,
} from "./moneybird-webhook-auth.js";

describe("moneybird webhook auth", () => {
  afterEach(() => {
    delete process.env.MONEYBIRD_WEBHOOK_TOKEN;
    delete process.env.MONEYBIRD_WEBHOOK_SECRET;
  });

  it("verifies the payload webhook token", () => {
    process.env.MONEYBIRD_WEBHOOK_TOKEN = "tok_test_123";
    assert.equal(verifyMoneybirdWebhookToken("tok_test_123"), true);
    assert.equal(verifyMoneybirdWebhookToken("wrong"), false);
    assert.equal(verifyMoneybirdWebhookToken(null), false);
  });

  it("verifies Moneybird-Signature HMAC", () => {
    const secret = "whsec_test";
    process.env.MONEYBIRD_WEBHOOK_SECRET = secret;
    const rawBody = '{"action":"sales_invoice_send_manually"}';
    const t = String(Math.floor(Date.now() / 1000));
    const v1 = createHmac("sha256", secret)
      .update(`${t}.${rawBody}`)
      .digest("hex");

    assert.equal(
      verifyMoneybirdWebhookSignature(rawBody, `t=${t},v1=${v1}`),
      true,
    );
    assert.equal(
      verifyMoneybirdWebhookSignature(rawBody, `t=${t},v1=deadbeef`),
      false,
    );
  });

  it("authorizes with token only when secret is unset", () => {
    process.env.MONEYBIRD_WEBHOOK_TOKEN = "tok_test_123";
    assert.equal(
      authorizeMoneybirdWebhook({
        rawBody: "{}",
        signatureHeader: null,
        payloadToken: "tok_test_123",
      }),
      true,
    );
    assert.equal(
      authorizeMoneybirdWebhook({
        rawBody: "{}",
        signatureHeader: null,
        payloadToken: "nope",
      }),
      false,
    );
  });

  it("tells the invoice and finance webhooks apart", () => {
    const env = {
      MONEYBIRD_WEBHOOK_TOKEN: "tok_invoice",
      MONEYBIRD_FINANCE_WEBHOOK_TOKEN: "tok_finance",
      MONEYBIRD_FINANCE_WEBHOOK_SECRET: "whsec_finance",
    };
    const rawBody = '{"action":"financial_statement_created"}';
    const t = String(Math.floor(Date.now() / 1000));
    const sign = (secret: string) =>
      `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex")}`;

    assert.equal(
      matchMoneybirdWebhook({ rawBody, signatureHeader: null, payloadToken: "tok_invoice" }, env),
      "invoice",
    );
    assert.equal(
      matchMoneybirdWebhook(
        { rawBody, signatureHeader: sign("whsec_finance"), payloadToken: "tok_finance" },
        env,
      ),
      "finance",
    );
    // Finance secret requires a valid signature, even with the right token.
    assert.equal(
      matchMoneybirdWebhook({ rawBody, signatureHeader: null, payloadToken: "tok_finance" }, env),
      null,
    );
    assert.equal(
      matchMoneybirdWebhook(
        { rawBody, signatureHeader: sign("whsec_wrong"), payloadToken: "tok_finance" },
        env,
      ),
      null,
    );
  });

  it("rejects everything when nothing is configured", () => {
    assert.equal(
      matchMoneybirdWebhook({ rawBody: "{}", signatureHeader: null, payloadToken: "x" }, {}),
      null,
    );
  });
});
