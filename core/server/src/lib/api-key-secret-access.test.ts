import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { evaluateApiKeySecretAccess } from "./api-key-secret-access.js";

const agentKey = {
  apiKeyId: "agent-key",
  contactId: "contact-1",
  isPaymentProposalAgentKey: false,
  isRemonSessionKey: false,
};
const paymentKey = {
  apiKeyId: "pay-key",
  contactId: "contact-1",
  isPaymentProposalAgentKey: true,
  isRemonSessionKey: false,
};
const accessKey = {
  apiKeyId: "access-key",
  contactId: null,
  isPaymentProposalAgentKey: false,
  isRemonSessionKey: false,
};
const firmKey = {
  apiKeyId: "1qVj6sVm5u_hG54LTZhy-",
  contactId: null,
  isPaymentProposalAgentKey: false,
  isRemonSessionKey: true,
};

describe("evaluateApiKeySecretAccess", () => {
  it("lets local_shell reveal/rotate agent, payment, access, and session keys", () => {
    for (const target of [agentKey, paymentKey, accessKey, firmKey]) {
      assert.deepEqual(
        evaluateApiKeySecretAccess({ kind: "local_shell", apiKeyId: null }, target),
        { allowed: true },
      );
    }
  });

  it("refuses API keys revealing Remon session keys (even self)", () => {
    const decision = evaluateApiKeySecretAccess(
      { kind: "api_key", apiKeyId: firmKey.apiKeyId },
      firmKey,
    );
    assert.equal(decision.allowed, false);
    assert.match((decision as { reason: string }).reason, /owner session/i);
  });

  it("refuses API keys revealing another Access key (BacksterDEV → Firm hole)", () => {
    const decision = evaluateApiKeySecretAccess(
      { kind: "api_key", apiKeyId: "8FV__N_V6xciDEne4C-YI" },
      firmKey,
    );
    assert.equal(decision.allowed, false);
  });

  it("refuses API keys revealing/rotating a different unbound Access key", () => {
    const decision = evaluateApiKeySecretAccess(
      { kind: "api_key", apiKeyId: "admin-key" },
      accessKey,
    );
    assert.equal(decision.allowed, false);
    assert.match((decision as { reason: string }).reason, /another key/i);
  });

  it("allows an unbound Access key to reveal/rotate itself", () => {
    assert.deepEqual(
      evaluateApiKeySecretAccess(
        { kind: "api_key", apiKeyId: accessKey.apiKeyId },
        accessKey,
      ),
      { allowed: true },
    );
  });

  it("refuses API keys revealing/rotating agent keys (including self)", () => {
    const decision = evaluateApiKeySecretAccess(
      { kind: "api_key", apiKeyId: agentKey.apiKeyId },
      agentKey,
    );
    assert.equal(decision.allowed, false);
  });

  it("refuses API keys on the payment-proposal agent key", () => {
    const decision = evaluateApiKeySecretAccess(
      { kind: "api_key", apiKeyId: paymentKey.apiKeyId },
      paymentKey,
    );
    assert.equal(decision.allowed, false);
    assert.match((decision as { reason: string }).reason, /payment-proposal/);
  });
});
