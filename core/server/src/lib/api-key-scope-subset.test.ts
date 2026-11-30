import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertScopePatchAllowed,
  assertScopesWithinCaller,
  scopesMissingFromCaller,
} from "./api-key-scope-subset.js";

describe("api-key scope subset (OS-214)", () => {
  it("lists scopes the caller lacks", () => {
    assert.deepEqual(
      scopesMissingFromCaller(["tasks:write"], ["tasks:write", "settings:write"]),
      ["settings:write"],
    );
    assert.deepEqual(
      scopesMissingFromCaller(["tasks:write", "settings:write"], ["tasks:write"]),
      [],
    );
  });

  it("allows local_shell any scopes", () => {
    assert.doesNotThrow(() =>
      assertScopesWithinCaller({
        auth: { kind: "local_shell", scopes: [] },
        requestedScopes: ["settings:write", "tasks:write"],
      }),
    );
  });

  it("denies API-key create escalation", () => {
    assert.throws(
      () =>
        assertScopesWithinCaller({
          auth: {
            kind: "api_key",
            scopes: ["tasks:write", "settings:write"],
          },
          requestedScopes: ["tasks:write", "contacts:write", "settings:write"],
        }),
      /SCOPE_ESCALATION/,
    );
  });

  it("allows equal or lesser scopes on create", () => {
    assert.doesNotThrow(() =>
      assertScopesWithinCaller({
        auth: {
          kind: "api_key",
          scopes: ["tasks:write", "tasks:read", "settings:write"],
        },
        requestedScopes: ["tasks:write", "tasks:read"],
      }),
    );
  });

  it("denies update that widens beyond existing or caller", () => {
    assert.throws(
      () =>
        assertScopePatchAllowed({
          auth: {
            kind: "api_key",
            scopes: ["tasks:write", "contacts:write", "settings:write"],
          },
          existingScopes: ["tasks:write"],
          nextScopes: ["tasks:write", "contacts:write"],
        }),
      /SCOPE_WIDEN_FORBIDDEN/,
    );
    assert.throws(
      () =>
        assertScopePatchAllowed({
          auth: {
            kind: "api_key",
            scopes: ["tasks:write"],
          },
          existingScopes: ["tasks:write", "contacts:write"],
          nextScopes: ["tasks:write", "contacts:write"],
        }),
      /SCOPE_ESCALATION/,
    );
  });

  it("allows update that narrows within caller", () => {
    assert.doesNotThrow(() =>
      assertScopePatchAllowed({
        auth: {
          kind: "api_key",
          scopes: ["tasks:write", "tasks:read", "settings:write"],
        },
        existingScopes: ["tasks:write", "tasks:read"],
        nextScopes: ["tasks:read"],
      }),
    );
  });
});
