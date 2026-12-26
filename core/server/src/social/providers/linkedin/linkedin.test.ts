import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { escapeLinkedInText, linkedInAuthorizeUrl, linkedInErrorFrom } from "./client.js";
import { linkedInPostBody, linkedInPostId, linkedInUrnOf } from "./service.js";
import { linkedInScopes } from "./store.js";

describe("linkedin text", () => {
  it("escapes reserved characters and keeps hashtags clickable", () => {
    assert.equal(escapeLinkedInText("Hi (team) @ work_now"), "Hi \\(team\\) \\@ work\\_now");
    assert.equal(escapeLinkedInText("#design is fun #2026"), "{hashtag|\\#|design} is fun {hashtag|\\#|2026}");
    assert.equal(escapeLinkedInText("a#b"), "a\\#b");
  });
});

describe("linkedin posts", () => {
  it("builds a text, single-image and multi-image post", () => {
    const text = linkedInPostBody({ authorUrn: "urn:li:person:abc", text: "Hello", imageUrns: [] });
    assert.equal(text.author, "urn:li:person:abc");
    assert.equal(text.lifecycleState, "PUBLISHED");
    assert.equal("content" in text, false);
    const one = linkedInPostBody({ authorUrn: "urn:li:person:abc", text: "", imageUrns: ["urn:li:image:1"], alts: ["Logo"] });
    assert.deepEqual(one.content, { media: { id: "urn:li:image:1", altText: "Logo" } });
    const two = linkedInPostBody({ authorUrn: "urn:li:organization:9", text: "x", imageUrns: ["urn:li:image:1", "urn:li:image:2"] });
    assert.deepEqual(two.content, { multiImage: { images: [{ id: "urn:li:image:1" }, { id: "urn:li:image:2" }] } });
  });

  it("round-trips post ids", () => {
    const id = linkedInPostId("urn:li:share:7300");
    assert.equal(id, "linkedin:urn:li:share:7300");
    assert.equal(linkedInUrnOf(id), "urn:li:share:7300");
    assert.equal(linkedInUrnOf("urn:li:ugcPost:99"), "urn:li:ugcPost:99");
    assert.equal(linkedInUrnOf("zernio-post:1"), null);
  });
});

describe("linkedin sign-in", () => {
  it("asks for company scopes only when approved", () => {
    assert.deepEqual(linkedInScopes(false), ["openid", "profile", "email", "w_member_social"]);
    assert.ok(linkedInScopes(true).includes("w_organization_social"));
    const url = new URL(
      linkedInAuthorizeUrl({ clientId: "abc123", redirectUri: "https://x.test/cb", state: "s", scopes: linkedInScopes(false) }),
    );
    assert.equal(url.searchParams.get("scope"), "openid profile email w_member_social");
    assert.equal(url.searchParams.get("redirect_uri"), "https://x.test/cb");
  });

  it("maps errors to messages people can act on", () => {
    assert.equal(linkedInErrorFrom(401, null).code, "linkedin_token_expired");
    assert.equal(linkedInErrorFrom(429, null).status, 429);
    assert.equal(linkedInErrorFrom(503, { message: "down" }).status, 502);
  });
});
