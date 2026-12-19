import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertMaySetApiKeyContactBinding,
  assertOwnerOrSelfKeyTarget,
  isOwnerAccessKeyAuth,
  isSelfApiKeyTarget,
} from "./api-key-cross-key-policy.js";
import { evaluateApiKeySecretAccess } from "./api-key-secret-access.js";

describe("api-key cross-key policy (OS-214)", () => {
  it("lets local_shell target any key id", () => {
    assert.doesNotThrow(() =>
      assertOwnerOrSelfKeyTarget({
        auth: { kind: "local_shell", apiKeyId: null },
        targetKeyId: "other-key",
      }),
    );
  });

  it("lets an API key target itself only", () => {
    assert.equal(
      isSelfApiKeyTarget({ kind: "api_key", apiKeyId: "self" }, "self"),
      true,
    );
    assert.doesNotThrow(() =>
      assertOwnerOrSelfKeyTarget({
        auth: { kind: "api_key", apiKeyId: "self" },
        targetKeyId: "self",
      }),
    );
    assert.throws(
      () =>
        assertOwnerOrSelfKeyTarget({
          auth: { kind: "api_key", apiKeyId: "self" },
          targetKeyId: "cloud-only-other",
        }),
      /CROSS_KEY_FORBIDDEN/,
    );
  });

  it("refuses contact binding for API keys; allows owner shell", () => {
    assert.doesNotThrow(() =>
      assertMaySetApiKeyContactBinding({
        auth: { kind: "local_shell" },
        contactId: "contact-eva",
      }),
    );
    assert.throws(
      () =>
        assertMaySetApiKeyContactBinding({
          auth: { kind: "api_key" },
          contactId: "contact-judith",
        }),
      /CONTACT_BIND_FORBIDDEN/,
    );
    assert.doesNotThrow(() =>
      assertMaySetApiKeyContactBinding({
        auth: { kind: "api_key" },
        contactId: null,
      }),
    );
  });

  describe("owner Access keys", () => {
    const access = {
      kind: "api_key" as const,
      apiKeyId: "firm",
      contactId: null,
      scopes: ["tasks:read", "settings:write"],
      apiKeyExpiresAt: null,
    };
    const others = {
      agent: { ...access, apiKeyId: "agent", contactId: "contact-eva" },
      applications: { ...access, apiKeyId: "app", scopes: ["tasks:read"] },
      tv: { ...access, apiKeyId: "tv", scopes: ["tv.today_counts"] },
      carddav: { ...access, apiKeyId: "cdav", scopes: ["carddav"] },
      // Contact not resolved (e.g. forwarded caller missing on this core).
      unknownContact: { ...access, apiKeyId: "unknown", contactId: undefined },
      // A temporary Access key must not copy / rotate keys that outlive it.
      expiring: { ...access, apiKeyId: "temp", apiKeyExpiresAt: new Date(Date.now() + 86_400_000) },
      unknownExpiry: { ...access, apiKeyId: "unknown-exp", apiKeyExpiresAt: undefined },
    };
    const target = {
      apiKeyId: "other",
      contactId: "contact-judith",
      isPaymentProposalAgentKey: false,
      isRemonSessionKey: false,
    };

    it("manage other keys: target, bind a contact, reveal a secret", () => {
      assert.equal(isOwnerAccessKeyAuth(access), true);
      assert.doesNotThrow(() =>
        assertOwnerOrSelfKeyTarget({ auth: access, targetKeyId: "other" }),
      );
      assert.doesNotThrow(() =>
        assertMaySetApiKeyContactBinding({ auth: access, contactId: "contact-eva" }),
      );
      assert.deepEqual(evaluateApiKeySecretAccess(access, target), { allowed: true });
    });

    it("still cannot touch Remon session keys or the payment-proposal key", () => {
      assert.equal(
        evaluateApiKeySecretAccess(access, { ...target, isRemonSessionKey: true }).allowed,
        false,
      );
      assert.equal(
        evaluateApiKeySecretAccess(access, { ...target, isPaymentProposalAgentKey: true })
          .allowed,
        false,
      );
    });

    for (const [kind, auth] of Object.entries(others)) {
      it(`${kind} keys cannot manage other keys`, () => {
        assert.equal(isOwnerAccessKeyAuth(auth), false);
        assert.throws(
          () => assertOwnerOrSelfKeyTarget({ auth, targetKeyId: "other" }),
          /CROSS_KEY_FORBIDDEN/,
        );
        assert.throws(
          () => assertMaySetApiKeyContactBinding({ auth, contactId: "contact-eva" }),
          /CONTACT_BIND_FORBIDDEN/,
        );
        assert.equal(evaluateApiKeySecretAccess(auth, target).allowed, false);
      });
    }
  });
});
