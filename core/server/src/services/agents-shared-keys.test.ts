import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { groupAgentsBySharedApiKey } from "./agents.js";

describe("groupAgentsBySharedApiKey (OS-213)", () => {
  it("flags keys linked to more than one agent", () => {
    const shared = groupAgentsBySharedApiKey([
      { id: "a1", name: "Alpha", apiKeyId: "key-shared" },
      { id: "a2", name: "Beta", apiKeyId: "key-shared" },
      { id: "a3", name: "Gamma", apiKeyId: "key-solo" },
      { id: "a4", name: "Delta", apiKeyId: null },
    ]);
    assert.equal(shared.length, 1);
    assert.equal(shared[0]?.apiKeyId, "key-shared");
    assert.deepEqual(
      shared[0]?.agents.map((row) => row.id).sort(),
      ["a1", "a2"],
    );
  });

  it("returns empty when every key is unique", () => {
    assert.deepEqual(
      groupAgentsBySharedApiKey([
        { id: "a1", name: "Alpha", apiKeyId: "k1" },
        { id: "a2", name: "Beta", apiKeyId: "k2" },
      ]),
      [],
    );
  });
});
