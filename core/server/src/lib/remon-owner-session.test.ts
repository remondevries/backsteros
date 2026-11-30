import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { agentInputTouchesIdentityFields } from "./remon-owner-session.js";

describe("agentInputTouchesIdentityFields", () => {
  it("is false for non-identity patches", () => {
    assert.equal(
      agentInputTouchesIdentityFields({ name: "Ralph", enabled: true }),
      false,
    );
  });

  it("is true when identity or webhook fields are present", () => {
    assert.equal(agentInputTouchesIdentityFields({ apiKeyId: "k1" }), true);
    assert.equal(agentInputTouchesIdentityFields({ contactId: null }), true);
    assert.equal(
      agentInputTouchesIdentityFields({ grokbotAgentId: "g1" }),
      true,
    );
    assert.equal(
      agentInputTouchesIdentityFields({ webhookUrl: "https://x.test/hook" }),
      true,
    );
    assert.equal(
      agentInputTouchesIdentityFields({ webhookSecret: "whsec" }),
      true,
    );
  });
});
