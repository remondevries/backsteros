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

  describe("Project (Applications) marker", () => {
    const access = {
      kind: "api_key" as const,
      apiKeyId: "firm",
      contactId: null,
      apiKeyExpiresAt: null,
      scopes: ["tasks:read", "tasks:write", "settings:write"] as never[],
    };

    it("a full Access key may grant the marker, data scopes stay capped", () => {
      assert.doesNotThrow(() =>
        assertScopesWithinCaller({
          auth: access,
          requestedScopes: ["tasks:read", "applications"],
        }),
      );
      assert.throws(
        () =>
          assertScopesWithinCaller({
            auth: access,
            requestedScopes: ["finance:write", "applications"],
          }),
        /SCOPE_ESCALATION: .*finance:write/,
      );
    });

    it("other callers still need the marker themselves", () => {
      for (const auth of [
        { ...access, contactId: "agent-contact" },
        { ...access, apiKeyExpiresAt: new Date(Date.now() + 86_400_000) },
        { kind: "api_key" as const, scopes: access.scopes },
      ]) {
        assert.throws(
          () =>
            assertScopesWithinCaller({
              auth,
              requestedScopes: ["tasks:read", "applications"],
            }),
          /SCOPE_ESCALATION: .*applications/,
        );
      }
    });
  });

  describe("Contacts sync (carddav)", () => {
    const access = {
      kind: "api_key" as const,
      apiKeyId: "firm",
      contactId: null,
      apiKeyExpiresAt: null,
      scopes: [
        "contacts:write",
        "organizations:write",
        "settings:write",
      ] as never[],
    };

    it("a full Access key with contact and organization write may grant it", () => {
      assert.doesNotThrow(() =>
        assertScopesWithinCaller({ auth: access, requestedScopes: ["carddav"] }),
      );
    });

    it("refuses it next to other scopes, and the TV door", () => {
      for (const requestedScopes of [
        ["carddav", "contacts:write"],
        ["tv.today_counts"],
      ]) {
        assert.throws(
          () => assertScopesWithinCaller({ auth: access, requestedScopes }),
          /SCOPE_ESCALATION/,
        );
      }
    });

    it("refuses agent, expiring, unknown and narrower callers", () => {
      for (const auth of [
        { ...access, contactId: "agent-contact" },
        { ...access, apiKeyExpiresAt: new Date(Date.now() + 86_400_000) },
        { kind: "api_key" as const, scopes: access.scopes },
        { ...access, scopes: ["contacts:write", "settings:write"] as never[] },
        {
          ...access,
          scopes: ["contacts:write", "organizations:write"] as never[],
        },
      ]) {
        assert.throws(
          () =>
            assertScopesWithinCaller({ auth, requestedScopes: ["carddav"] }),
          /SCOPE_ESCALATION: .*carddav/,
        );
      }
    });
  });
});
