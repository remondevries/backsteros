import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertScopeNarrowPreservesKeyType } from "./api-key-scope-type.js";

describe("api-key scope type preservation (OS-214)", () => {
  it("refuses dropping the applications marker", () => {
    assert.throws(
      () =>
        assertScopeNarrowPreservesKeyType({
          contactId: null,
          existingScopes: ["tasks:read", "applications"],
          nextScopes: ["tasks:read"],
        }),
      /applications marker/,
    );
  });

  it("allows narrowing applications data scopes while keeping the marker", () => {
    assert.doesNotThrow(() =>
      assertScopeNarrowPreservesKeyType({
        contactId: null,
        existingScopes: ["tasks:read", "tasks:write", "applications"],
        nextScopes: ["tasks:read", "applications"],
      }),
    );
  });

  it("refuses emptying agent scopes", () => {
    assert.throws(
      () =>
        assertScopeNarrowPreservesKeyType({
          contactId: "agent-contact",
          existingScopes: ["tasks:write", "chat:write"],
          nextScopes: ["settings:write"],
        }),
      /SCOPE_TYPE_CHANGE/,
    );
  });

  it("allows narrowing agent scopes within agent shape", () => {
    assert.doesNotThrow(() =>
      assertScopeNarrowPreservesKeyType({
        contactId: "agent-contact",
        existingScopes: ["tasks:write", "tasks:read", "chat:write"],
        nextScopes: ["tasks:read", "chat:write"],
      }),
    );
  });
});
