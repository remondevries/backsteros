import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chatMessageIdFor,
  emailThreadIdFor,
  timerTimeEntryId,
} from "./crypto.js";

/**
 * Rows derived on both cores (timer ledger, AgentMail threads, Chatwoot
 * messages) must get the same id on each core, or replication forks them.
 */
describe("replication stable ids", () => {
  it("are deterministic and nanoid-length", () => {
    for (const id of [
      timerTimeEntryId("ws", "act-1"),
      emailThreadIdFor("ws", "inbox", "thread-1"),
      chatMessageIdFor("ws", "47"),
    ]) {
      assert.equal(id.length, 21);
    }
    assert.equal(timerTimeEntryId("ws", "act-1"), timerTimeEntryId("ws", "act-1"));
    assert.equal(
      emailThreadIdFor("ws", "inbox", "thread-1"),
      emailThreadIdFor("ws", "inbox", "thread-1"),
    );
    assert.equal(chatMessageIdFor("ws", "47"), chatMessageIdFor("ws", "47"));
  });

  it("differ per key and per kind", () => {
    assert.notEqual(timerTimeEntryId("ws", "a"), timerTimeEntryId("ws", "b"));
    assert.notEqual(timerTimeEntryId("ws1", "a"), timerTimeEntryId("ws2", "a"));
    assert.notEqual(
      emailThreadIdFor("ws", "inbox-a", "t"),
      emailThreadIdFor("ws", "inbox-b", "t"),
    );
    assert.notEqual(chatMessageIdFor("ws", "1"), timerTimeEntryId("ws", "1"));
  });
});
