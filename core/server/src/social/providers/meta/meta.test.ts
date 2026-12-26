import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";

import {
  socialFeedCommentSchema,
  socialFeedPostSchema,
  socialAnalyticsSnapshotSchema,
  socialNotificationSchema,
} from "@backsteros/contracts";

import { buildBasicAnalytics } from "../basic-analytics.js";
import { appSecretProof, META_GRAPH_VERSION, META_SCOPES, metaDialogUrl, metaErrorFrom } from "./client.js";
import {
  commentNotifications,
  facebookPostToFeedPost,
  flattenFacebookComments,
  flattenInstagramComments,
  instagramMediaToFeedPost,
  metaObjectId,
  metaPostId,
} from "./map.js";

const AUTHOR = { name: "Lemo Design", handle: "lemodesign", avatarUrl: null, followersCount: 120 };

describe("meta ids", () => {
  it("prefixes and strips the platform", () => {
    assert.equal(metaPostId("facebook", "123_456"), "facebook:123_456");
    assert.equal(metaObjectId("facebook", "facebook:123_456"), "123_456");
    assert.equal(metaObjectId("instagram", "instagram:1789"), "1789");
    assert.equal(metaObjectId("facebook", "123_456"), "123_456");
  });

  it("refuses ids of another platform", () => {
    assert.equal(metaObjectId("facebook", "instagram:1789"), null);
    assert.equal(metaObjectId("instagram", "bluesky:at://x"), null);
  });
});

describe("meta feed mapping", () => {
  it("maps a Page post with counts and image", () => {
    const post = facebookPostToFeedPost(
      {
        id: "1_2",
        message: "Hello",
        created_time: "2026-12-20T10:00:00+0000",
        permalink_url: "https://facebook.com/1/posts/2",
        full_picture: "https://cdn/x.jpg",
        shares: { count: 3 },
        reactions: { summary: { total_count: 7 } },
        comments: { summary: { total_count: 2 } },
      },
      AUTHOR,
      "business",
    );
    assert.equal(post.id, "facebook:1_2");
    assert.equal(post.likeCount, 7);
    assert.equal(post.replyCount, 2);
    assert.equal(post.repostCount, 3);
    assert.equal(post.own, true);
    assert.ok(socialFeedPostSchema.safeParse(post).success);
  });

  it("uses the video thumbnail and first carousel image on Instagram", () => {
    const video = instagramMediaToFeedPost(
      { id: "9", media_type: "VIDEO", media_url: "v.mp4", thumbnail_url: "t.jpg", timestamp: "2026-12-20T10:00:00+0000" },
      AUTHOR,
      "business",
    );
    assert.equal(video.imageUrl, "t.jpg");
    const carousel = instagramMediaToFeedPost(
      {
        id: "10",
        media_type: "CAROUSEL_ALBUM",
        children: { data: [{ media_type: "IMAGE", media_url: "a.jpg" }] },
        like_count: 4,
        comments_count: 1,
      },
      AUTHOR,
      "personal",
    );
    assert.equal(carousel.imageUrl, "a.jpg");
    assert.equal(carousel.likeCount, 4);
    assert.ok(socialFeedPostSchema.safeParse(carousel).success);
  });
});

describe("meta comments", () => {
  it("flattens Facebook replies after their parent", () => {
    const comments = flattenFacebookComments("facebook:1_2", [
      {
        id: "c1",
        message: "Nice",
        from: { id: "u1", name: "Ann", picture: { data: { url: "p.jpg" } } },
        comments: { data: [{ id: "c2", message: "Thanks" }] },
      },
    ]);
    assert.deepEqual(comments.map(comment => comment.id), ["c1", "c2"]);
    assert.equal(comments[0]?.authorAvatarUrl, "p.jpg");
    assert.equal(comments[1]?.authorName, "Facebook user");
    for (const comment of comments) assert.ok(socialFeedCommentSchema.safeParse(comment).success);
  });

  it("flattens Instagram replies", () => {
    const comments = flattenInstagramComments("instagram:9", [
      { id: "i1", text: "Love it", username: "ann", replies: { data: [{ id: "i2", text: "!", from: { username: "lemo" } }] } },
    ]);
    assert.deepEqual(comments.map(comment => comment.authorHandle), ["ann", "lemo"]);
  });
});

describe("meta notifications", () => {
  it("lists other people's comments newest first and skips the Page's own", () => {
    const comment = (id: string, handle: string, createdAt: string) => ({
      id,
      postId: "facebook:1_2",
      authorName: handle,
      authorHandle: handle,
      authorAvatarUrl: null,
      body: `hi from ${handle}`,
      createdAt,
      likeCount: 0,
    });
    const items = commentNotifications(
      "facebook",
      [
        comment("c1", "anna", "2026-12-20T10:00:00Z"),
        comment("c2", "page-1", "2026-12-26T09:00:00Z"),
        comment("c3", "bram", "2026-12-26T08:00:00Z"),
      ],
      { ownIds: ["page-1", null], now: new Date("2026-12-26T12:00:00Z") },
    );
    assert.deepEqual(
      items.map(item => [item.id, item.read]),
      [
        ["facebook:comment:c3", false],
        ["facebook:comment:c1", true],
      ],
    );
    assert.equal(items[0]?.postId, "facebook:1_2");
    assert.equal(items[0]?.reason, "reply");
    for (const item of items) socialNotificationSchema.parse(item);
  });
});

describe("meta client helpers", () => {
  it("maps Graph errors to statuses people can act on", () => {
    assert.equal(metaErrorFrom(400, { error: { code: 190, message: "expired" } }).status, 401);
    assert.equal(metaErrorFrom(403, { error: { code: 200, message: "no perm" } }).status, 403);
    assert.equal(metaErrorFrom(400, { error: { code: 4, message: "limit" } }).status, 429);
    assert.equal(metaErrorFrom(500, null).status, 502);
    assert.equal(metaErrorFrom(400, { error: { code: 100, message: "bad field" } }).message, "bad field");
  });

  it("signs tokens with the app secret", () => {
    assert.equal(appSecretProof("tok", "sec"), createHmac("sha256", "sec").update("tok").digest("hex"));
  });

  it("builds the login dialog with scopes, or a Login for Business config", () => {
    const withScopes = new URL(metaDialogUrl({ appId: "123", redirectUri: "https://firm/cb", state: "s" }));
    assert.equal(withScopes.pathname, `/${META_GRAPH_VERSION}/dialog/oauth`);
    assert.equal(withScopes.searchParams.get("scope"), META_SCOPES.join(","));
    assert.equal(withScopes.searchParams.get("redirect_uri"), "https://firm/cb");
    const withConfig = new URL(
      metaDialogUrl({ appId: "123", redirectUri: "https://firm/cb", state: "s", configId: "777" }),
    );
    assert.equal(withConfig.searchParams.get("config_id"), "777");
    assert.equal(withConfig.searchParams.get("scope"), null);
  });
});

describe("basic analytics", () => {
  it("sums interactions per day inside the period", () => {
    const now = new Date("2026-12-26T12:00:00Z");
    const snapshot = buildBasicAnalytics({
      platform: "facebook",
      platformLabel: "Facebook",
      accountKind: "business",
      period: "7d",
      followers: 50,
      now,
      posts: [
        { postId: "facebook:1", title: "A", createdAt: "2026-12-25T09:00:00Z", interactions: 5 },
        { postId: "facebook:2", title: "B", createdAt: "2026-12-25T18:00:00Z", interactions: 3 },
        { postId: "facebook:3", title: "Old", createdAt: "2026-12-10T09:00:00Z", interactions: 99 },
      ],
    });
    assert.ok(socialAnalyticsSnapshotSchema.safeParse(snapshot).success);
    const engagement = snapshot.metrics.find(metric => metric.id === "engagement");
    assert.equal(engagement?.valueLabel, "8");
    assert.equal(engagement?.series.find(point => point.date === "2026-12-25")?.value, 8);
    assert.equal(snapshot.topPosts[0]?.postId, "facebook:1");
  });
});
