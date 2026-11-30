import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AuthContext } from "../middleware/auth.js";
import { writeActorForComment, writeActorFromAuth } from "./write-actor.js";

function apiKeyAuth(
  contactId: string | null = "key-contact",
  scopes: string[] = ["tasks:write"],
): AuthContext {
  return {
    kind: "api_key",
    workspaceId: "ws",
    userId: "user-1",
    clerkUserId: null,
    apiKeyId: "key-1",
    contactId,
    membershipRole: null,
    scopes: scopes as AuthContext["scopes"],
  };
}

describe("writeActorForComment", () => {
  it("lets portal-scoped keys attribute comments to a client contact", () => {
    const actor = writeActorForComment(
      apiKeyAuth(null, ["tasks:write", "portal"]),
      { authorContactId: "portal-contact" },
    );
    assert.deepEqual(actor, {
      userId: null,
      contactId: "portal-contact",
      kind: "contact",
    });
  });

  it("allows override only when it matches the key's own contact", () => {
    const actor = writeActorForComment(apiKeyAuth("key-contact"), {
      authorContactId: "key-contact",
    });
    assert.deepEqual(actor, {
      userId: null,
      contactId: "key-contact",
      kind: "contact",
    });
  });

  it("ignores spoofed authorContactId that is not the key contact", () => {
    const actor = writeActorForComment(apiKeyAuth("key-contact"), {
      authorContactId: "remon-or-judith",
    });
    assert.deepEqual(actor, writeActorFromAuth(apiKeyAuth("key-contact")));
  });

  it("falls back to the API key contact when no authorContactId is sent", () => {
    const actor = writeActorForComment(apiKeyAuth("key-contact"), {});
    assert.deepEqual(actor, writeActorFromAuth(apiKeyAuth("key-contact")));
  });

  it("does not let spoofed authorContactId win over activityActor agent", () => {
    const actor = writeActorForComment(apiKeyAuth("key-contact"), {
      activityActor: "agent",
      authorContactId: "portal-contact",
    });
    assert.deepEqual(actor, {
      userId: null,
      contactId: "key-contact",
      kind: "contact",
    });
  });

  it("uses the API key contact when activityActor is agent and no override", () => {
    const actor = writeActorForComment(apiKeyAuth("key-contact"), {
      activityActor: "agent",
    });
    assert.deepEqual(actor, {
      userId: null,
      contactId: "key-contact",
      kind: "contact",
    });
  });

  it("keeps agent authorship when activityActor is agent and no contact is available", () => {
    const actor = writeActorForComment(apiKeyAuth(null), {
      activityActor: "agent",
    });
    assert.deepEqual(actor, { userId: null, kind: "agent" });
  });
});
