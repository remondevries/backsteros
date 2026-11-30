import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  canWritePowerSyncTable,
  writeScopeForPowerSyncTable,
} from "./powersync-table-scopes.js";

describe("PowerSync table scopes (OS-214)", () => {
  it("maps tables to write scopes", () => {
    assert.equal(writeScopeForPowerSyncTable("task_comments"), "tasks:write");
    assert.equal(writeScopeForPowerSyncTable("contacts"), "contacts:write");
    assert.equal(
      writeScopeForPowerSyncTable("email_thread_comments"),
      "email:send",
    );
  });

  it("allows unrestricted when scopes are empty", () => {
    assert.equal(canWritePowerSyncTable("contacts", []), true);
    assert.equal(canWritePowerSyncTable("contacts", null), true);
  });

  it("denies tables outside the key scopes", () => {
    assert.equal(
      canWritePowerSyncTable("contacts", ["tasks:write", "settings:write"]),
      false,
    );
    assert.equal(
      canWritePowerSyncTable("task_comments", ["tasks:write", "settings:write"]),
      true,
    );
  });
});
