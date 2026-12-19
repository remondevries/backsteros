import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createNudgeCoalescer, type ReplicationNudgeInput } from "./nudge.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("peer nudge coalescing", () => {
  it("wakes at once, then folds a burst into one trailing wake", async () => {
    const sent: ReplicationNudgeInput[] = [];
    const nudge = createNudgeCoalescer((input) => sent.push(input), 20);
    for (let i = 0; i < 50; i += 1) {
      nudge({ workspaceId: "ws", entity: "financial_transaction", entityId: `tx${i}` });
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.entityId, "tx0");
    await wait(40);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.entityId, undefined);
    assert.match(sent[1]?.reason ?? "", /coalesced/);
  });

  it("sends no trailing wake for a single write", async () => {
    const sent: ReplicationNudgeInput[] = [];
    const nudge = createNudgeCoalescer((input) => sent.push(input), 10);
    nudge({ workspaceId: "ws", entity: "task", entityId: "t1" });
    await wait(25);
    assert.equal(sent.length, 1);
  });

  it("keeps entities and workspaces separate", () => {
    const sent: ReplicationNudgeInput[] = [];
    const nudge = createNudgeCoalescer((input) => sent.push(input), 10);
    nudge({ workspaceId: "ws", entity: "task", entityId: "t1" });
    nudge({ workspaceId: "ws", entity: "contact", entityId: "c1" });
    nudge({ workspaceId: "ws2", entity: "task", entityId: "t2" });
    assert.equal(sent.length, 3);
  });

  it("never coalesces document or comment nudges", () => {
    const sent: ReplicationNudgeInput[] = [];
    const nudge = createNudgeCoalescer((input) => sent.push(input), 10);
    nudge({ workspaceId: "ws", entity: "document", storageKey: "a.md" });
    nudge({ workspaceId: "ws", entity: "document", storageKey: "b.md" });
    nudge({ workspaceId: "ws", entity: "task_comment", entityId: "c1", taskId: "t1" });
    nudge({ workspaceId: "ws", entity: "task_comment", entityId: "c2", taskId: "t1" });
    assert.equal(sent.length, 4);
  });
});
