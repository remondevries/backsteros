import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertMaySetApiKeyContactBinding,
  assertOwnerOrSelfKeyTarget,
  isSelfApiKeyTarget,
} from "./api-key-cross-key-policy.js";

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
});
