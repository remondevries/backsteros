import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  agentActorClerkIdForApiKey,
  agentActorClerkIdForContact,
  agentActorUserIdForApiKey,
  agentActorUserIdForContact,
  isRemonSessionApiKey,
  isRemonSessionApiKeyName,
  reloadRemonSessionApiKeyIdsFromEnv,
  REMON_SESSION_API_KEY_IDS,
  setRemonSessionApiKeyIdsForTests,
} from "./acting-user.js";

describe("deterministic agent actors (OS-213)", () => {
  it("derives stable contact- and key-tied ids", () => {
    assert.equal(
      agentActorClerkIdForContact("c1"),
      "agent:contact:c1",
    );
    assert.equal(
      agentActorClerkIdForApiKey("k1"),
      "agent:api_key:k1",
    );
    assert.equal(
      agentActorUserIdForContact("c1"),
      agentActorUserIdForContact("c1"),
    );
    assert.notEqual(
      agentActorUserIdForContact("c1"),
      agentActorUserIdForContact("c2"),
    );
    assert.notEqual(
      agentActorUserIdForApiKey("k1"),
      agentActorUserIdForContact("c1"),
    );
    assert.equal(agentActorUserIdForContact("c1").length, 21);
  });
});

describe("Remon session keys by id (OS-214 fail closed)", () => {
  afterEach(() => {
    delete process.env.REMON_SESSION_API_KEY_IDS;
    reloadRemonSessionApiKeyIdsFromEnv();
  });

  it("never grants Remon by name", () => {
    assert.equal(isRemonSessionApiKeyName("Firm"), false);
    assert.equal(isRemonSessionApiKeyName("Macbook"), false);
    assert.equal(
      isRemonSessionApiKey({
        apiKeyId: "not-a-session-id",
        apiKeyName: "Firm",
      }),
      false,
    );
  });

  it("recognizes hardcoded live device ids", () => {
    reloadRemonSessionApiKeyIdsFromEnv();
    for (const id of REMON_SESSION_API_KEY_IDS) {
      assert.equal(
        isRemonSessionApiKey({ apiKeyId: id, apiKeyName: "Anything" }),
        true,
        id,
      );
    }
  });

  it("test helper can replace the allowlist", () => {
    setRemonSessionApiKeyIdsForTests(["only-this"]);
    assert.equal(
      isRemonSessionApiKey({ apiKeyId: "only-this", apiKeyName: "Firm" }),
      true,
    );
    assert.equal(
      isRemonSessionApiKey({
        apiKeyId: REMON_SESSION_API_KEY_IDS[0],
        apiKeyName: "Macbook",
      }),
      false,
    );
  });
});
