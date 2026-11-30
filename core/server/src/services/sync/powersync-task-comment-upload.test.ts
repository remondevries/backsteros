import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { POWERSYNC_SKIPPABLE_ERRORS } from "./payload-mappers.js";
import {
  sanitizePowerSyncTaskCommentUpload,
  taskCommentClientMutationAllowed,
} from "./powersync-task-comment-upload.js";

describe("sanitizePowerSyncTaskCommentUpload", () => {
  it("passes through non-task_comments tables", () => {
    const entry = {
      table: "tasks",
      op: "PATCH" as const,
      id: "t1",
      data: { title: "x" },
    };
    const result = sanitizePowerSyncTaskCommentUpload(entry);
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.entry, entry);
  });

  it("strips author, timestamps, and import fields on create", () => {
    const result = sanitizePowerSyncTaskCommentUpload({
      table: "task_comments",
      op: "PUT",
      id: "c1",
      data: {
        task_id: "t1",
        body: "hi",
        author_user_id: "impersonate",
        author_contact_id: "c-imp",
        author_email: "x@y.z",
        created_at: "2020-01-01T00:00:00.000Z",
        occurred_at: "2020-01-01T00:00:00.000Z",
        imported_at: "2020-01-01T00:00:00.000Z",
        imported_by_contact_id: "c-imp",
        imported_by_actor: "user",
        visibility: "internal",
      },
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.entry.data, {
      task_id: "t1",
      body: "hi",
      visibility: "internal",
    });
    assert.equal(result.entry.op, "PUT");
  });

  it("keeps resolve intent and maps resolved_at to boolean intent", () => {
    const ok = sanitizePowerSyncTaskCommentUpload({
      table: "task_comments",
      op: "PATCH",
      id: "c1",
      data: { resolved: true, body: "ok" },
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.entry.data?.resolved, true);
      assert.equal(ok.entry.data?.body, "ok");
    }

    const fromAt = sanitizePowerSyncTaskCommentUpload({
      table: "task_comments",
      op: "PATCH",
      id: "c1",
      data: { resolved_at: "2020-01-01T00:00:00.000Z" },
    });
    assert.equal(fromAt.ok, true);
    if (fromAt.ok) {
      assert.equal(fromAt.entry.data?.resolved, true);
      assert.equal(fromAt.entry.data?.resolved_at, undefined);
    }

    const clear = sanitizePowerSyncTaskCommentUpload({
      table: "task_comments",
      op: "PATCH",
      id: "c1",
      data: { resolved_at: null },
    });
    assert.equal(clear.ok, true);
    if (clear.ok) assert.equal(clear.entry.data?.resolved, false);
  });

  it("allows deletes unchanged", () => {
    const entry = {
      table: "task_comments",
      op: "DELETE" as const,
      id: "c1",
    };
    const result = sanitizePowerSyncTaskCommentUpload(entry);
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.entry, entry);
  });
});

describe("taskCommentClientMutationAllowed", () => {
  it("requires matching author_user_id", () => {
    assert.equal(
      taskCommentClientMutationAllowed({
        authorUserId: "u1",
        actingUserId: "u1",
      }),
      true,
    );
    assert.equal(
      taskCommentClientMutationAllowed({
        authorUserId: "u1",
        actingUserId: "u2",
      }),
      false,
    );
    assert.equal(
      taskCommentClientMutationAllowed({
        authorUserId: "u1",
        actingUserId: null,
      }),
      false,
    );
  });

  it("falls back to contact ownership when user author is null", () => {
    assert.equal(
      taskCommentClientMutationAllowed({
        authorUserId: null,
        authorContactId: "c1",
        actingContactId: "c1",
      }),
      true,
    );
    assert.equal(
      taskCommentClientMutationAllowed({
        authorUserId: null,
        authorContactId: "c1",
        actingContactId: "c2",
      }),
      false,
    );
  });

  it("rejects rows with no author", () => {
    assert.equal(
      taskCommentClientMutationAllowed({
        authorUserId: null,
        authorContactId: null,
        actingUserId: "u1",
      }),
      false,
    );
  });

  it("allows workspace owner to moderate any comment", () => {
    assert.equal(
      taskCommentClientMutationAllowed({
        authorUserId: "agent-1",
        actingUserId: "remon",
        actingIsWorkspaceOwner: true,
      }),
      true,
    );
    assert.equal(
      taskCommentClientMutationAllowed({
        authorUserId: null,
        authorContactId: null,
        actingUserId: "remon",
        actingIsWorkspaceOwner: true,
      }),
      true,
    );
  });

  it("lists ownership errors as PowerSync-skippable", () => {
    for (const code of [
      "TASK_COMMENT_NOT_OWNED",
      "TASK_COMMENT_AUTHOR_REQUIRED",
      "TASK_COMMENT_RESOLVED_AT_FORBIDDEN",
    ]) {
      assert.ok(
        POWERSYNC_SKIPPABLE_ERRORS.has(code),
        `${code} must be PowerSync-skippable`,
      );
    }
  });
});
