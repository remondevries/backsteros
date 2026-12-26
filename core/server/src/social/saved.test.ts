import assert from "node:assert/strict";
import { test } from "node:test";

import { savedItemId, toSavedItem } from "./saved.js";

const post = {
  id: "bluesky:at://x/1", authorName: "Ana", authorHandle: "ana", authorAvatarUrl: null, authorFollowersCount: null,
  platform: "bluesky", accountKind: "personal", body: "hi", imageUrl: null, createdAt: "2026-12-26T10:00:00Z",
  replyCount: 0, repostCount: 0, likeCount: 0, saveCount: 0, permalink: null, feed: "both", own: false,
} as const;

test("saved ids are stable so a second save (or the other core) hits the same row", () => {
  assert.equal(savedItemId({ kind: "post", accountKind: "personal", post: post as never }), "post:bluesky:at://x/1");
  assert.equal(
    savedItemId({ kind: "search", platform: "bluesky", accountKind: "personal", query: " #Design " }),
    "search:bluesky:personal:#design",
  );
  assert.equal(savedItemId({ kind: "account", platform: "instagram", accountKind: "business", handle: "@NatGeo" }), "account:instagram:natgeo");
});

test("rows map back to typed saved items", () => {
  const created = new Date("2026-12-26T10:00:00Z");
  const search = toSavedItem({ id: "s", kind: "search", platform: "mastodon", accountKind: "personal", data: { query: "#rust" }, createdAt: created });
  assert.equal(search.query, "#rust");
  assert.equal(search.post, null);
  const account = toSavedItem({ id: "a", kind: "account", platform: "instagram", accountKind: "business", data: { handle: "natgeo", name: null }, createdAt: created });
  assert.deepEqual(account.account, { handle: "natgeo", name: "natgeo", avatarUrl: null });
  const saved = toSavedItem({ id: "p", kind: "post", platform: "bluesky", accountKind: "personal", data: { post }, createdAt: created });
  assert.equal(saved.post?.body, "hi");
});
