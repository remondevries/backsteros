import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { mastodonInstanceSchema, socialFeedPostSchema, socialNotificationSchema } from "@backsteros/contracts";

import { mastodonAuthorizeUrl } from "./client.js";
import { mastodonNotifications, mastodonPostId, mastodonStatusId, mastodonText, mastodonToFeedPost } from "./service.js";

const AUTHOR = { id: "mastodon-account:1@fosstodon.org", accountId: "1", name: "Remon", handle: "remon@fosstodon.org", avatarUrl: null, followersCount: 10 };

describe("mastodon", () => {
  it("normalizes the server and refuses addresses", () => {
    assert.equal(mastodonInstanceSchema.parse("https://Fosstodon.org/"), "fosstodon.org");
    assert.equal(mastodonInstanceSchema.parse("fosstodon.org/@remon"), "fosstodon.org");
    assert.equal(mastodonInstanceSchema.safeParse("127.0.0.1").success, false);
    assert.equal(mastodonInstanceSchema.safeParse("localhost").success, false);
  });

  it("turns status HTML into text", () => {
    assert.equal(
      mastodonText('<p>Hello <a href="x">@anna</a> &amp; co</p><p>Line two<br/>three &#39;ok&#39;</p>'),
      "Hello @anna & co\n\nLine two\nthree 'ok'",
    );
  });

  it("maps a status to a feed post", () => {
    const post = mastodonToFeedPost(
      {
        id: "1123",
        content: "<p>Hi</p>",
        created_at: "2026-12-26T10:00:00.000Z",
        url: "https://fosstodon.org/@remon/1123",
        replies_count: 2,
        reblogs_count: 1,
        favourites_count: 5,
        favourited: true,
        media_attachments: [{ id: "m", preview_url: "https://cdn/p.jpg" }],
      },
      AUTHOR,
      "personal",
    );
    assert.equal(post.id, "mastodon:1123");
    assert.equal(mastodonStatusId(post.id), "1123");
    assert.equal(post.imageUrl, "https://cdn/p.jpg");
    assert.equal(post.viewerLiked, true);
    socialFeedPostSchema.parse(post);
  });

  it("maps notifications and marks replies", () => {
    const items = mastodonNotifications(
      [
        { id: "1", type: "favourite", created_at: "2026-12-26T09:00:00Z", account: { id: "a", acct: "anna@x.y", username: "anna" }, status: { id: "9" } },
        {
          id: "2",
          type: "mention",
          created_at: "2026-12-20T09:00:00Z",
          account: { id: "b", acct: "bram", username: "bram" },
          status: { id: "10", content: "<p>nice</p>", in_reply_to_id: "9" } as never,
        },
      ],
      new Date("2026-12-26T12:00:00Z"),
    );
    assert.deepEqual(items.map(item => [item.reason, item.read, item.postId]), [
      ["like", false, mastodonPostId("9")],
      ["reply", true, mastodonPostId("10")],
    ]);
    for (const item of items) socialNotificationSchema.parse(item);
  });

  it("builds the sign-in URL on the user's server", () => {
    const url = new URL(mastodonAuthorizeUrl({ instance: "fosstodon.org", clientId: "c", redirectUri: "https://x.test/cb", state: "s" }));
    assert.equal(url.host, "fosstodon.org");
    assert.equal(url.searchParams.get("scope"), "read write");
  });
});
