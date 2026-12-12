import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CLIENT_COMMENT_INBOX_STATUS,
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
    assert.equal(
      resolveTaskCommentAuthorSide({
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

  it("infers client from contact actors and team otherwise", () => {
    assert.equal(
      resolveTaskCommentAuthorSide({
        authorKind: "contact",
        contactId: "client-1",
        ownerContactId: "owner-1",
      }),
      "client",
    );
    assert.equal(
      resolveTaskCommentAuthorSide({
        authorKind: "user",
        contactId: null,
        ownerContactId: "owner-1",
      }),
      "team",
    );
    assert.equal(
      resolveTaskCommentAuthorSide({
        authorKind: "agent",
        ownerContactId: "owner-1",
      }),
      "team",
    );
  });

  it("keeps agent personas and activityActor=agent on the team side", () => {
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
        authorKind: "contact",
        contactId: "ralph-1",
        ownerContactId: "owner-1",
        agentLinked: true,
      }),
      "team",
    );
  });
});

describe("taskCommentInboxAttention", () => {
  it("stamps inboxUpdatedAt and moves to triage for client comments", () => {
    assert.deepEqual(
      taskCommentInboxAttention({
        authorSide: "client",
        currentStatus: "in_progress",
      }),
      {
        stampInboxUpdated: true,
        clearInboxUpdated: false,
        status: CLIENT_COMMENT_INBOX_STATUS,
      },
    );
  });

  it("stamps without status change when already triage", () => {
    assert.deepEqual(
      taskCommentInboxAttention({
        authorSide: "client",
        currentStatus: "triage",
      }),
      {
        stampInboxUpdated: true,
        clearInboxUpdated: false,
      },
    );
  });

  it("clears the marker on team replies", () => {
    assert.deepEqual(
      taskCommentInboxAttention({
        authorSide: "team",
        currentStatus: "triage",
      }),
      {
        stampInboxUpdated: false,
        clearInboxUpdated: true,
      },
    );
  });
});
