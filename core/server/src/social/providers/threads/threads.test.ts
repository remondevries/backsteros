import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { socialFeedPostSchema, socialNotificationSchema } from "@backsteros/contracts";

import { THREADS_SCOPES, threadsAuthorizeUrl, threadsErrorFrom } from "./client.js";
import { threadsNotifications, threadsObjectId, threadsPostId, threadsReplies, threadsToFeedPost } from "./service.js";

const AUTHOR = { id: "threads-account:1", name: "Remon", handle: "remon", avatarUrl: null, followersCount: 40 };

describe("threads", () => {
  it("round-trips post ids", () => {
    assert.equal(threadsPostId("1789"), "threads:1789");
    assert.equal(threadsObjectId("threads:1789"), "1789");
    assert.equal(threadsObjectId("facebook:1_2"), null);
  });

  it("maps a post with counts and the first carousel image", () => {
    const post = threadsToFeedPost(
      {
        id: "55",
        text: "Hello",
        media_type: "CAROUSEL_ALBUM",
        permalink: "https://www.threads.net/@remon/post/x",
        timestamp: "2026-12-26T10:00:00+0000",
        children: { data: [{ media_type: "IMAGE", media_url: "https://cdn/1.jpg" }] },
      },
      AUTHOR,
      "personal",
      { likes: 3, replies: 2, reposts: 1, quotes: 1, views: 90 },
    );
    assert.equal(post.id, "threads:55");
    assert.equal(post.imageUrl, "https://cdn/1.jpg");
    assert.equal(post.repostCount, 2);
    socialFeedPostSchema.parse(post);
  });

  it("lists other people's replies as notifications, newest first", () => {
    const replies = threadsReplies("threads:55", [
      { id: "r1", text: "nice", username: "anna", timestamp: "2026-12-26T09:00:00Z" },
      { id: "r2", text: "thanks", username: "remon", timestamp: "2026-12-26T09:30:00Z" },
      { id: "r3", text: "old", username: "bram", timestamp: "2026-12-20T09:00:00Z" },
    ]);
    const items = threadsNotifications(replies, { ownHandle: "remon", now: new Date("2026-12-26T12:00:00Z") });
    assert.deepEqual(
      items.map(item => [item.id, item.read]),
      [
        ["threads:reply:r1", false],
        ["threads:reply:r3", true],
      ],
    );
    for (const item of items) socialNotificationSchema.parse(item);
  });

  it("builds the sign-in URL and maps errors", () => {
    const url = new URL(threadsAuthorizeUrl({ appId: "123456", redirectUri: "https://x.test/cb", state: "s" }));
    assert.equal(url.searchParams.get("scope"), THREADS_SCOPES.join(","));
    assert.equal(threadsErrorFrom(400, { error: { code: 190 } }).code, "threads_token_expired");
    assert.equal(threadsErrorFrom(500, null).status, 502);
  });
});

import { threadsSearchPost as searchPost } from "./discover.js";

it("Threads search results: others' posts aren't own, own handle is", () => {
  const other = searchPost(
    { id: "123", text: "hello", username: "ana", permalink: "https://www.threads.net/@ana/post/x", timestamp: "2026-12-26T10:00:00Z" },
    { accountKind: "personal", ownHandle: "me" },
  );
  assert.equal(other.id, "threads:123");
  assert.equal(other.own, false);
  assert.equal(other.authorHandle, "ana");
  assert.equal(searchPost({ id: "124", username: "ME" }, { accountKind: "personal", ownHandle: "me" }).own, true);
});
