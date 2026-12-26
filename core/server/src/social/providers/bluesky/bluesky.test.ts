import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  blueskyId,
  blueskyNotification,
  blueskyPostToFeedPost,
  blueskyUriFromId,
  flattenBlueskyReplies,
  parseAtUri,
  type BlueskyPostView,
} from "./map.js";
import { buildBlueskyFacets, countGraphemes, findRichTextMatches } from "./richtext.js";

const OWN = "did:plc:own";
const uri = (did: string, rkey: string) => `at://${did}/app.bsky.feed.post/${rkey}`;

function post(overrides: Partial<BlueskyPostView> = {}): BlueskyPostView {
  return {
    uri: uri(OWN, "3abc"),
    cid: "cid1",
    author: { did: OWN, handle: "remon.bsky.social", displayName: "Remon" },
    record: { text: "Hello", createdAt: "2026-12-20T10:00:00.000Z" },
    replyCount: 2,
    repostCount: 1,
    quoteCount: 1,
    likeCount: 5,
    ...overrides,
  };
}

describe("bluesky ids", () => {
  it("round-trips AT URIs through Network ids", () => {
    const id = blueskyId(uri(OWN, "3abc"));
    assert.equal(id, "bluesky:at://did:plc:own/app.bsky.feed.post/3abc");
    assert.equal(blueskyUriFromId(id), uri(OWN, "3abc"));
    assert.equal(blueskyUriFromId("zernio-post:123"), null);
    assert.deepEqual(parseAtUri(uri(OWN, "3abc")), {
      repo: OWN,
      collection: "app.bsky.feed.post",
      rkey: "3abc",
    });
  });
});

describe("bluesky rich text", () => {
  it("finds links, mentions and tags without overlaps", () => {
    const matches = findRichTextMatches(
      "See https://lemo-design.nl/work. Thanks @alice.bsky.social #design!",
    );
    assert.deepEqual(
      matches.map(match => [match.kind, match.value]),
      [
        ["link", "https://lemo-design.nl/work"],
        ["mention", "alice.bsky.social"],
        ["tag", "design"],
      ],
    );
  });

  it("uses UTF-8 byte offsets and drops unknown mentions", async () => {
    const text = "Café 🎉 #ship @ghost.example";
    const facets = await buildBlueskyFacets(text, async () => null);
    assert.equal(facets.length, 1);
    const [tag] = facets;
    // "Café 🎉 " is 5 + 1 + 4 + 1 = 11 bytes.
    assert.deepEqual(tag?.index, { byteStart: 11, byteEnd: 16 });
    assert.deepEqual(tag?.features, [{ $type: "app.bsky.richtext.facet#tag", tag: "ship" }]);
  });

  it("resolves mentions to DIDs", async () => {
    const facets = await buildBlueskyFacets("Hi @bob.test", async handle =>
      handle === "bob.test" ? "did:plc:bob" : null,
    );
    assert.deepEqual(facets[0]?.features, [
      { $type: "app.bsky.richtext.facet#mention", did: "did:plc:bob" },
    ]);
    assert.deepEqual(facets[0]?.index, { byteStart: 3, byteEnd: 12 });
  });

  it("counts graphemes, not code units", () => {
    assert.equal(countGraphemes("👍🏽ab"), 3);
  });
});

describe("bluesky mapping", () => {
  it("maps own posts with counts, permalink and flags", () => {
    const mapped = blueskyPostToFeedPost(
      post({ viewer: { like: "at://did:plc:own/app.bsky.feed.like/1" } }),
      { accountKind: "personal", ownDid: OWN, followersCount: 42 },
    );
    assert.equal(mapped.platform, "bluesky");
    assert.equal(mapped.authorName, "Remon");
    assert.equal(mapped.repostCount, 2);
    assert.equal(mapped.likeCount, 5);
    assert.equal(mapped.authorFollowersCount, 42);
    assert.equal(mapped.permalink, "https://bsky.app/profile/remon.bsky.social/post/3abc");
    assert.equal(mapped.viewerLiked, true);
    assert.equal(mapped.own, true);
  });

  it("uses the first image from image and media embeds", () => {
    const withImage = blueskyPostToFeedPost(
      post({ embed: { images: [{ fullsize: "https://cdn/full.jpg", alt: "A desk" }] } }),
      { accountKind: "personal", ownDid: "did:plc:other" },
    );
    assert.equal(withImage.imageUrl, "https://cdn/full.jpg");
    assert.equal(withImage.imageAlt, "A desk");
    assert.equal(withImage.own, false);
  });

  it("flattens nested replies oldest first", () => {
    const root = blueskyId(uri(OWN, "root"));
    const comments = flattenBlueskyReplies(
      {
        post: post(),
        replies: [
          {
            post: post({
              uri: uri("did:plc:a", "r2"),
              record: { text: "second", createdAt: "2026-12-21T10:00:00.000Z" },
            }),
            replies: [
              {
                post: post({
                  uri: uri("did:plc:b", "r3"),
                  record: { text: "nested", createdAt: "2026-12-22T10:00:00.000Z" },
                }),
              },
            ],
          },
          {
            post: post({
              uri: uri("did:plc:c", "r1"),
              record: { text: "first", createdAt: "2026-12-20T11:00:00.000Z" },
            }),
          },
        ],
      },
      root,
    );
    assert.deepEqual(
      comments.map(comment => comment.body),
      ["first", "second", "nested"],
    );
    assert.ok(comments.every(comment => comment.postId === root));
  });

  it("points likes at the liked post and replies at their thread", () => {
    const author = { did: "did:plc:a", handle: "a.test" };
    const like = blueskyNotification({
      uri: "at://did:plc:a/app.bsky.feed.like/1",
      cid: "c",
      author,
      reason: "like",
      reasonSubject: uri(OWN, "3abc"),
      isRead: false,
      indexedAt: "2026-12-20T10:00:00.000Z",
    });
    assert.equal(like.postId, blueskyId(uri(OWN, "3abc")));
    assert.equal(like.body, null);
    const replyView = {
      uri: uri("did:plc:a", "rep"),
      cid: "c",
      author,
      reason: "reply",
      record: { text: "Nice", reply: { root: { uri: uri(OWN, "root") } } },
      isRead: true,
      indexedAt: "2026-12-20T10:00:00.000Z",
    };
    const reply = blueskyNotification(replyView);
    assert.equal(reply.postId, blueskyId(uri(OWN, "root")));
    assert.equal(reply.body, "Nice");
    assert.equal(
      blueskyNotification({ ...replyView, reason: "starterpack-joined" }).reason,
      "other",
    );
  });
});
