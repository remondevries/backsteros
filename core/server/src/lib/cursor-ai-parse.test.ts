import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  extractTaskRewriteJson,
  CursorAiError,
  buildResearchPrompt,
  DEFAULT_RESEARCH_INSTRUCTIONS,
} from "../lib/cursor-ai-parse.js";

describe("extractTaskRewriteJson", () => {
  it("parses raw JSON", () => {
    const result = extractTaskRewriteJson(
      '{"title":"Hello","description":"World"}',
    );
    assert.equal(result.title, "Hello");
    assert.equal(result.description, "World");
  });

  it("parses fenced JSON", () => {
    const result = extractTaskRewriteJson(
      'Here you go:\n```json\n{"title":"A","description":"B"}\n```\n',
    );
    assert.equal(result.title, "A");
    assert.equal(result.description, "B");
  });

  it("rejects missing JSON", () => {
    assert.throws(
      () => extractTaskRewriteJson("no json here"),
      (err: unknown) =>
        err instanceof CursorAiError && err.code === "bad_response",
    );
  });
});

describe("buildResearchPrompt", () => {
  it("uses default research instructions", () => {
    const prompt = buildResearchPrompt("T", "D");
    assert.ok(prompt.startsWith(DEFAULT_RESEARCH_INSTRUCTIONS));
    assert.ok(prompt.includes("Title:\nT"));
  });
});
