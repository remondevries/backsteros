import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  resolveTaskCommentAuthorSide,
  taskCommentInboxAttention,
} from "./task-comment-inbox-attention.js";

describe("resolveTaskCommentAuthorSide", () => {
  it("forces workspace owner contact to team even when contact-shaped", () => {
    assert.equal(
      resolveTaskCommentAuthorSide({
        authorSide: "client",
        authorKind: "contact",
        contactId: "owner-1",
        ownerContactId: "owner-1",
      }),
      "team",
    );
  });

  it("honours explicit client/team when not the owner contact", () => {
    assert.equal(
      resolveTaskCommentAuthorSide({
        authorSide: "client",
        contactId: "client-1",
        ownerContactId: "owner-1",
      }),
      "client",
    );
    assert.equal(
      resolveTaskCommentAuthorSide({
        authorSide: "team",
        contactId: "client-1",
        ownerContactId: "owner-1",
      }),
      "team",
    );
  });

  it("keeps agent personas on the team authorSide", () => {
    assert.equal(
      resolveTaskCommentAuthorSide({
        authorKind: "contact",
        contactId: "ralph-1",
        ownerContactId: "owner-1",
        activityActor: "agent",
      }),
      "team",
    );
    assert.equal(
      resolveTaskCommentAuthorSide({
        authorSide: "client",
        contactId: "ralph-1",
        ownerContactId: "owner-1",
        agentLinked: true,
      }),
      "team",
    );
  });
});

describe("taskCommentInboxAttention", () => {
  it("stamps for client comments without changing status", () => {
    assert.deepEqual(taskCommentInboxAttention({ authorSide: "client" }), {
      stampInboxUpdated: true,
      clearInboxUpdated: false,
    });
  });

  it("stamps for agent authors even when authorSide is team", () => {
    assert.deepEqual(
      taskCommentInboxAttention({
        authorSide: "team",
        agentAuthor: true,
      }),
      {
        stampInboxUpdated: true,
        clearInboxUpdated: false,
      },
    );
  });

  it("clears the marker on Remon/Firm team replies", () => {
    assert.deepEqual(taskCommentInboxAttention({ authorSide: "team" }), {
      stampInboxUpdated: false,
      clearInboxUpdated: true,
    });
  });
});
