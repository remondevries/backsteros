import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { wouldTaskLabelParentCycle } from "./task-label-nesting.js";

describe("wouldTaskLabelParentCycle", () => {
  it("rejects self as parent", () => {
    assert.equal(
      wouldTaskLabelParentCycle("a", "a", new Map([["a", null]])),
      true,
    );
  });

  it("allows nesting under an unrelated group", () => {
    const parentById = new Map<string, string | null>([
      ["root", null],
      ["mid", "root"],
    ]);
    assert.equal(wouldTaskLabelParentCycle("leaf", "mid", parentById), false);
    assert.equal(wouldTaskLabelParentCycle("mid", "root", parentById), false);
  });

  it("rejects moving a group under its descendant", () => {
    const parentById = new Map<string, string | null>([
      ["root", null],
      ["mid", "root"],
      ["leaf", "mid"],
    ]);
    assert.equal(wouldTaskLabelParentCycle("root", "leaf", parentById), true);
    assert.equal(wouldTaskLabelParentCycle("root", "mid", parentById), true);
    assert.equal(wouldTaskLabelParentCycle("mid", "leaf", parentById), true);
  });
});
