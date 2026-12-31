
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isDeletedStub,
  syncEntityForTable,
} from "./reconcile-delete-guard.js";

const DELETE_AT = "2026-12-27T16:33:39.000Z";

describe("reconcile delete guard", () => {
  it("does not resurrect a row whose latest event is a delete at or after its timestamp", () => {
    assert.equal(
      isDeletedStub(
        { key: "a", rowTime: "2026-12-26T20:00:05.000Z", softDeleted: false },
        { entityId: "a", operation: "delete", createdAt: DELETE_AT, softDelete: false },
      ),
      true,
    );
    assert.equal(
      isDeletedStub(
        { key: "a", rowTime: DELETE_AT, softDeleted: false },
        { entityId: "a", operation: "delete", createdAt: DELETE_AT, softDelete: false },
      ),
      true,
    );
  });

  it("still syncs a row recreated after its delete", () => {
    // Same deterministic id, written again after the delete.
    assert.equal(
      isDeletedStub(
        { key: "a", rowTime: "2026-12-28T09:00:00.000Z", softDeleted: false },
        { entityId: "a", operation: "delete", createdAt: DELETE_AT, softDelete: false },
      ),
      false,
    );
    // A later upsert is the latest event: not deleted.
    assert.equal(
      isDeletedStub(
        { key: "a", rowTime: "2026-12-26T20:00:05.000Z", softDeleted: false },
        { entityId: "a", operation: "upsert", createdAt: "2026-12-28T09:00:00.000Z", softDelete: false },
      ),
      false,
    );
  });

  it("syncs a row with no delete event as before", () => {
    assert.equal(
      isDeletedStub(
        { key: "a", rowTime: "2026-12-26T20:00:05.000Z", softDeleted: false },
        undefined,
      ),
      false,
    );
    assert.equal(
      isDeletedStub(
        { key: "a", rowTime: "2026-12-26T20:00:05.000Z", softDeleted: false },
        { entityId: "a", operation: "upsert", createdAt: DELETE_AT, softDelete: false },
      ),
      false,
    );
  });

  it("keeps syncing soft-deleted tombstone rows", () => {
    assert.equal(
      isDeletedStub(
        { key: "a", rowTime: "2026-12-26T20:00:05.000Z", softDeleted: true },
        { entityId: "a", operation: "delete", createdAt: DELETE_AT, softDelete: true },
      ),
      false,
    );
  });

  it("maps id-keyed replicated tables to sync entities", () => {
    assert.equal(syncEntityForTable("email_threads"), "email_thread");
    assert.equal(syncEntityForTable("tasks"), "task");
    assert.equal(syncEntityForTable("projects"), "project");
    assert.equal(syncEntityForTable("financial_transactions"), "financial_transaction");
    assert.equal(syncEntityForTable("documents"), "document");
    assert.equal(syncEntityForTable("workspace_settings"), null);
    assert.equal(syncEntityForTable("entity_counters"), null);
  });
});
