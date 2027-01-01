import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMAIL_THREAD_CLIENT_WRITABLE_KEYS,
  emailThreadCommentClientMutationAllowed,
  sanitizePowerSyncEmailUpload,
} from "./powersync-email-upload.js";
import { POWERSYNC_SKIPPABLE_ERRORS } from "./payload-mappers.js";

describe("sanitizePowerSyncEmailUpload", () => {
  it("lists the client-writable email_threads columns", () => {
    assert.deepEqual([...EMAIL_THREAD_CLIENT_WRITABLE_KEYS].sort(), [
      "assignee_id",
      "contact_id",
      "due_date",
      "label_ids",
      "organization_id",
      "priority",
      "project_id",
      "related_contact_ids",
      "status",
    ]);
  });

  it("rejects client deletes of email_threads", () => {
    const result = sanitizePowerSyncEmailUpload({
      table: "email_threads",
      op: "DELETE",
      id: "et-1",
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.skipReason, "EMAIL_THREAD_CLIENT_DELETE_FORBIDDEN");
    }
  });

  it("strips server-owned thread fields and forces PATCH", () => {
    const result = sanitizePowerSyncEmailUpload({
      table: "email_threads",
      op: "PUT",
      id: "et-1",
      data: {
        status: "waiting",
        priority: 2,
        due_date: "2026-12-01T00:00:00.000Z",
        assignee_id: "c1",
        project_id: "p1",
        contact_id: "c2",
        organization_id: "o1",
        inbox_id: "inbox-evil",
        thread_key: "thr-evil",
        number: 999,
        message_parties: "{}",
        last_processed_inbound_message_id: "msg-x",
        last_processed_inbound_at: "2026-11-30T00:00:00.000Z",
      },
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.entry.op, "PATCH");
      assert.deepEqual(result.entry.data, {
        status: "waiting",
        priority: 2,
        due_date: "2026-12-01T00:00:00.000Z",
        assignee_id: "c1",
        project_id: "p1",
        contact_id: "c2",
        organization_id: "o1",
      });
    }
  });

  it("allows clearing inbox_updated_at to null via acknowledge flag", () => {
    const result = sanitizePowerSyncEmailUpload({
      table: "email_threads",
      op: "PATCH",
      id: "et-1",
      data: {
        status: "triage",
        acknowledge_inbox_update: true,
      },
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.entry.data?.inbox_updated_at, null);
      assert.equal(result.entry.data?.acknowledge_inbox_update, true);
    }
  });

  it("allows inbox_updated_at null but rejects setting a timestamp", () => {
    const clear = sanitizePowerSyncEmailUpload({
      table: "email_threads",
      op: "PATCH",
      id: "et-1",
      data: { inbox_updated_at: null },
    });
    assert.equal(clear.ok, true);
    if (clear.ok) {
      assert.equal(clear.entry.data?.inbox_updated_at, null);
    }

    const set = sanitizePowerSyncEmailUpload({
      table: "email_threads",
      op: "PATCH",
      id: "et-1",
      data: { inbox_updated_at: "2026-11-30T00:00:00.000Z" },
    });
    assert.equal(set.ok, false);
    if (!set.ok) {
      assert.equal(set.skipReason, "EMAIL_THREAD_INBOX_UPDATED_SET_FORBIDDEN");
    }
  });

  it("forces comment author to user and strips author_user_id", () => {
    const result = sanitizePowerSyncEmailUpload({
      table: "email_thread_comments",
      op: "PUT",
      id: "ec-1",
      data: {
        body: "Note",
        author: "agent",
        author_user_id: "evil-user",
        email_thread_id: "et-1",
        inbox_id: "inbox-1",
        thread_key: "thr-1",
      },
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.entry.data, {
        body: "Note",
        email_thread_id: "et-1",
        author: "user",
      });
    }
  });

  it("allows comment deletes unchanged", () => {
    const result = sanitizePowerSyncEmailUpload({
      table: "email_thread_comments",
      op: "DELETE",
      id: "ec-1",
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.entry.op, "DELETE");
    }
  });

  it("passes through non-email tables", () => {
    const entry = {
      table: "tasks",
      op: "PATCH" as const,
      id: "t1",
      data: { status: "done" },
    };
    const result = sanitizePowerSyncEmailUpload(entry);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.entry, entry);
    }
  });
});

describe("email thread comment ownership + FK skippable errors", () => {
  it("enforces per-user ownership when authorUserId is set", () => {
    assert.equal(
      emailThreadCommentClientMutationAllowed({
        author: "user",
        authorUserId: "u1",
        actingUserId: "u1",
      }),
      true,
    );
    assert.equal(
      emailThreadCommentClientMutationAllowed({
        author: "user",
        authorUserId: "u1",
        actingUserId: "u2",
      }),
      false,
    );
    assert.equal(
      emailThreadCommentClientMutationAllowed({
        author: "agent",
        authorUserId: null,
        actingUserId: "u1",
      }),
      false,
    );
    assert.equal(
      emailThreadCommentClientMutationAllowed({
        author: "user",
        authorUserId: null,
        actingUserId: "u1",
      }),
      true,
    );
    assert.equal(
      emailThreadCommentClientMutationAllowed({
        author: "user",
        authorUserId: "u1",
        actingUserId: null,
      }),
      false,
    );
  });

  it("lists ownership and FK errors as PowerSync-skippable", () => {
    for (const code of [
      "EMAIL_THREAD_COMMENT_NOT_OWNED",
      "EMAIL_THREAD_INBOX_UPDATED_SET_FORBIDDEN",
      "ORGANIZATION_NOT_FOUND",
      "CONTACT_NOT_FOUND",
      "PROJECT_NOT_FOUND",
    ]) {
      assert.ok(
        POWERSYNC_SKIPPABLE_ERRORS.has(code),
        `${code} must be PowerSync-skippable`,
      );
    }
  });
});
