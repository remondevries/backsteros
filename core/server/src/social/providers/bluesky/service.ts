import type {
  CreateSocialFeedCommentResult,
  PublishSocialPostResult,
  SocialAnalyticsMetric,
  SocialAnalyticsPoint,
  SocialAnalyticsSnapshot,
  SocialDiscoverPostsList,
  SocialDiscoverSummary,
  SocialFeedCommentsList,
  SocialFeedList,
  SocialFeedPostReactionsList,
  SocialNotificationsList,
} from "@backsteros/contracts";

import { blueskyPublicGet, BlueskyApiError, type BlueskyClient } from "./client.js";
import {
  blueskyId,
  blueskyNotification,
  blueskyPostToComment,
  blueskyPostToFeedPost,
  blueskySuggestedProfile,
  blueskyUriFromId,
  flattenBlueskyReplies,
  parseAtUri,
  type BlueskyAuthor,
  type BlueskyFeedItem,
  type BlueskyNotificationView,
  type BlueskyPostView,
  type BlueskyThreadNode,
} from "./map.js";
import { BLUESKY_MAX_GRAPHEMES, buildBlueskyFacets, countGraphemes } from "./richtext.js";
import { buildBasicAnalytics } from "../basic-analytics.js";
import { blueskyClientFor, upsertBlueskyAccount, type AccountKind } from "./store.js";
import type { PostImage } from "../publish-images.js";
import type { PostVideo } from "../publish-video.js";

type Kind = { accountKind: AccountKind };

function requireUri(id: string, what = "post"): string {
  const uri = blueskyUriFromId(id);
  if (!uri) throw new BlueskyApiError(400, `Not a Bluesky ${what} id`, "bad_request");
  return uri;
}

async function profileOf(client: BlueskyClient) {
  return client.get<BlueskyAuthor & { followersCount?: number }>("app.bsky.actor.getProfile", {
    actor: client.did,
  });
}

async function getPost(client: BlueskyClient, uri: string): Promise<BlueskyPostView> {
  const body = await client.get<{ posts: BlueskyPostView[] }>("app.bsky.feed.getPosts", { uris: [uri] });
  const post = body.posts[0];
  if (!post) throw new BlueskyApiError(404, "Bluesky post not found", "not_found");
  return post;
}

/** The connected account's own posts (no reposts, no replies). */
export async function listBlueskyFeedPosts(
  workspaceId: string,
  query: Kind,
): Promise<SocialFeedList> {
  const client = await blueskyClientFor(workspaceId, query.accountKind);
  const [profile, feed] = await Promise.all([
    profileOf(client),
    client.get<{ feed: BlueskyFeedItem[] }>("app.bsky.feed.getAuthorFeed", {
      actor: client.did,
      limit: 30,
      filter: "posts_no_replies",
    }),
  ]);
  // Keep the account row fresh (avatar, followers) on each read.
  await upsertBlueskyAccount(workspaceId, profile).catch(() => undefined);
  const posts = feed.feed
    .filter(item => !item.reason && item.post.author.did === client.did)
    .map(item =>
      blueskyPostToFeedPost(item.post, {
        accountKind: query.accountKind,
        ownDid: client.did,
        followersCount: profile.followersCount ?? null,
      }),
    );
  return { source: "live", platform: "bluesky", accountKind: query.accountKind, posts };
}

export async function listBlueskyComments(
  workspaceId: string,
  query: Kind & { postId: string },
): Promise<SocialFeedCommentsList> {
  const client = await blueskyClientFor(workspaceId, query.accountKind);
  const body = await client.get<{ thread: BlueskyThreadNode }>("app.bsky.feed.getPostThread", {
    uri: requireUri(query.postId),
    depth: 6,
    parentHeight: 0,
  });
  return {
    source: "live",
    platform: "bluesky",
    accountKind: query.accountKind,
    postId: query.postId,
    comments: flattenBlueskyReplies(body.thread, query.postId),
  };
}

export async function listBlueskyReactions(
  workspaceId: string,
  query: Kind & { postId: string },
): Promise<SocialFeedPostReactionsList> {
  const client = await blueskyClientFor(workspaceId, query.accountKind);
  const body = await client.get<{ likes: { actor: BlueskyAuthor }[] }>("app.bsky.feed.getLikes", {
    uri: requireUri(query.postId),
    limit: 50,
  });
  return {
    source: "live",
    platform: "bluesky",
    accountKind: query.accountKind,
    postId: query.postId,
    reactions: body.likes.map(({ actor }) => ({
      id: actor.did,
      reactionType: "LIKE",
      name: actor.displayName?.trim() || actor.handle,
      headline: `@${actor.handle}`,
      profileUrl: `https://bsky.app/profile/${actor.handle}`,
      avatarUrl: actor.avatar ?? null,
    })),
  };
}

async function postRecord(
  client: BlueskyClient,
  text: string,
  extra: Record<string, unknown> = {},
) {
  const body = text.trim();
  if (!body && !extra.embed) throw new BlueskyApiError(400, "Write something to post", "bad_request");
  if (countGraphemes(body) > BLUESKY_MAX_GRAPHEMES) {
    throw new BlueskyApiError(
      400,
      `Bluesky posts are limited to ${BLUESKY_MAX_GRAPHEMES} characters`,
      "too_long",
    );
  }
  const facets = await buildBlueskyFacets(body, async handle => {
    const resolved = await client.get<{ did: string }>("com.atproto.identity.resolveHandle", { handle });
    return resolved.did;
  });
  return client.post<{ uri: string; cid: string }>("com.atproto.repo.createRecord", {
    repo: client.did,
    collection: "app.bsky.feed.post",
    record: {
      $type: "app.bsky.feed.post",
      text: body,
      createdAt: new Date().toISOString(),
      ...(facets.length ? { facets } : {}),
      ...extra,
    },
  });
}

/** Bluesky's blob limit for post images. */
const BLUESKY_IMAGE_MAX_BYTES = 1_000_000;

async function imagesEmbed(client: BlueskyClient, images: readonly PostImage[]) {
  if (!images.length) return {};
  const uploaded = [];
  for (const image of images) {
    if (image.bytes.byteLength > BLUESKY_IMAGE_MAX_BYTES) {
      throw new BlueskyApiError(400, "Bluesky images must be 1 MB or smaller", "image_too_large");
    }
    const { blob } = await client.upload<{ blob: unknown }>(
      "com.atproto.repo.uploadBlob",
      image.bytes,
      image.contentType,
    );
    uploaded.push({ alt: image.alt, image: blob });
  }
  return { embed: { $type: "app.bsky.embed.images", images: uploaded } };
}

async function videoEmbed(client: BlueskyClient, video: PostVideo) {
  if (video.contentType !== "video/mp4") {
    throw new BlueskyApiError(400, "Bluesky takes MP4 videos only. Export the video as MP4.", "bad_video");
  }
  const { blob } = await client.upload<{ blob: unknown }>("com.atproto.repo.uploadBlob", video.bytes, video.contentType);
  return { embed: { $type: "app.bsky.embed.video", video: blob } };
}

export async function publishBlueskyPost(
  workspaceId: string,
  input: Kind & { body: string; firstComment?: string | null; images?: readonly PostImage[]; video?: PostVideo | null },
): Promise<PublishSocialPostResult> {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const embed = input.video ? await videoEmbed(client, input.video) : await imagesEmbed(client, input.images ?? []);
  const created = await postRecord(client, input.body, embed);
  const firstComment = input.firstComment?.trim();
  if (firstComment) {
    const ref = { uri: created.uri, cid: created.cid };
    await postRecord(client, firstComment, { reply: { root: ref, parent: ref } });
  }
  return {
    posts: [
      {
        id: blueskyId(created.uri),
        platform: "bluesky",
        accountId: client.did,
        status: "published",
        text: input.body.trim(),
        postedAt: new Date().toISOString(),
      },
    ],
  };
}

export async function likeBlueskyPost(workspaceId: string, input: Kind & { postId: string }) {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const post = await getPost(client, requireUri(input.postId));
  if (post.viewer?.like) return { liked: true, alreadyReacted: true, reactionType: "LIKE" };
  await client.post("com.atproto.repo.createRecord", {
    repo: client.did,
    collection: "app.bsky.feed.like",
    record: {
      $type: "app.bsky.feed.like",
      subject: { uri: post.uri, cid: post.cid },
      createdAt: new Date().toISOString(),
    },
  });
  return { liked: true, alreadyReacted: false, reactionType: "LIKE" };
}

async function deleteRecordAt(client: BlueskyClient, uri: string, label: string) {
  const parts = parseAtUri(uri);
  if (!parts) throw new BlueskyApiError(400, `Not a Bluesky ${label}`, "bad_request");
  if (parts.repo !== client.did) {
    throw new BlueskyApiError(403, `You can only delete your own ${label}s`, "forbidden");
  }
  await client.post("com.atproto.repo.deleteRecord", {
    repo: client.did,
    collection: parts.collection,
    rkey: parts.rkey,
  });
}

export async function unlikeBlueskyPost(workspaceId: string, input: Kind & { postId: string }) {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const post = await getPost(client, requireUri(input.postId));
  if (post.viewer?.like) await deleteRecordAt(client, post.viewer.like, "like");
  return { liked: false as const };
}

export async function deleteBlueskyPost(workspaceId: string, input: Kind & { postId: string }) {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  await deleteRecordAt(client, requireUri(input.postId), "post");
  return { deleted: true as const };
}

export async function createBlueskyComment(
  workspaceId: string,
  input: Kind & { postId: string; body: string; parentCommentId?: string | null },
): Promise<CreateSocialFeedCommentResult> {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const rootUri = requireUri(input.postId);
  const parentUri = input.parentCommentId ? requireUri(input.parentCommentId, "comment") : rootUri;
  const [root, parent] = await Promise.all([
    getPost(client, rootUri),
    parentUri === rootUri ? null : getPost(client, parentUri),
  ]);
  const rootRef = root.record.reply?.root ?? { uri: root.uri, cid: root.cid };
  const parentRef = parent ? { uri: parent.uri, cid: parent.cid } : { uri: root.uri, cid: root.cid };
  const created = await postRecord(client, input.body, { reply: { root: rootRef, parent: parentRef } });
  const post = await getPost(client, created.uri);
  return blueskyPostToComment(post, input.postId);
}

export async function deleteBlueskyComment(
  workspaceId: string,
  input: Kind & { commentId: string },
) {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  await deleteRecordAt(client, requireUri(input.commentId, "comment"), "comment");
  return { deleted: true as const };
}

/** Search (with `q`) or the following timeline. */
export async function listBlueskyDiscoverPosts(
  workspaceId: string,
  query: Kind & { q?: string; cursor?: string },
): Promise<SocialDiscoverPostsList> {
  const client = await blueskyClientFor(workspaceId, query.accountKind);
  const context = { accountKind: query.accountKind, ownDid: client.did };
  const text = query.q?.trim() ?? "";
  if (text.startsWith("@") && text.length > 1) {
    // An account: its profile and own posts.
    const actor = text.slice(1).toLowerCase();
    const profile = await client.get<BlueskyAuthor & { postsCount?: number }>("app.bsky.actor.getProfile", { actor });
    const feed = await client.get<{ feed: BlueskyFeedItem[]; cursor?: string }>("app.bsky.feed.getAuthorFeed", {
      actor: profile.did,
      limit: 30,
      cursor: query.cursor,
      filter: "posts_no_replies",
    });
    return {
      source: "live",
      platform: "bluesky",
      profile: {
        id: profile.did,
        name: profile.displayName?.trim() || profile.handle,
        handle: profile.handle,
        avatarUrl: profile.avatar ?? null,
        bio: profile.description?.trim() || null,
        followersCount: profile.followersCount ?? null,
        postsCount: profile.postsCount ?? null,
        following: Boolean(profile.viewer?.following),
      },
      posts: feed.feed.map(item => blueskyPostToFeedPost(item.post, context)),
      cursor: feed.cursor ?? null,
    };
  }
  if (text) {
    const body = await client.get<{ posts: BlueskyPostView[]; cursor?: string }>("app.bsky.feed.searchPosts", {
      q: text,
      sort: "top",
      limit: 30,
      cursor: query.cursor,
    });
    return {
      source: "live",
      platform: "bluesky",
      posts: body.posts.map(post => blueskyPostToFeedPost(post, context)),
      cursor: body.cursor ?? null,
    };
  }
  const body = await client.get<{ feed: BlueskyFeedItem[]; cursor?: string }>("app.bsky.feed.getTimeline", {
    limit: 30,
    cursor: query.cursor,
  });
  const seen = new Set<string>();
  const posts = body.feed
    .filter(item => {
      if (seen.has(item.post.uri)) return false;
      seen.add(item.post.uri);
      return true;
    })
    .map(item => blueskyPostToFeedPost(item.post, context));
  return { source: "live", platform: "bluesky", posts, cursor: body.cursor ?? null };
}

export async function listBlueskyNotifications(
  workspaceId: string,
  query: Kind,
): Promise<SocialNotificationsList> {
  const client = await blueskyClientFor(workspaceId, query.accountKind);
  const body = await client.get<{ notifications: BlueskyNotificationView[] }>(
    "app.bsky.notification.listNotifications",
    { limit: 50 },
  );
  return {
    source: "live",
    platform: "bluesky",
    notifications: body.notifications.map(blueskyNotification),
  };
}

type TrendingTopic = { topic: string; displayName?: string; description?: string; link?: string };

export async function getBlueskyDiscoverSummary(
  workspaceId: string,
  query: Kind,
): Promise<SocialDiscoverSummary> {
  const client = await blueskyClientFor(workspaceId, query.accountKind);
  const [suggestions, trending] = await Promise.all([
    client
      .get<{ actors: BlueskyAuthor[] }>("app.bsky.actor.getSuggestions", { limit: 5 })
      .catch(() => ({ actors: [] as BlueskyAuthor[] })),
    blueskyPublicGet<{ topics: TrendingTopic[] }>("app.bsky.unspecced.getTrendingTopics", { limit: 6 }).catch(
      () => ({ topics: [] as TrendingTopic[] }),
    ),
  ]);
  return {
    source: "live",
    platform: "bluesky",
    suggestions: suggestions.actors.map(blueskySuggestedProfile),
    trending: trending.topics.map((topic, index) => ({
      id: `${index}:${topic.topic}`,
      title: topic.displayName?.trim() || topic.topic,
      description: topic.description?.trim() || null,
      url: topic.link ? `https://bsky.app${topic.link}` : null,
    })),
  };
}

export async function followBlueskyProfile(workspaceId: string, input: Kind & { profileId: string }) {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const profile = await client.get<BlueskyAuthor>("app.bsky.actor.getProfile", { actor: input.profileId });
  if (!profile.viewer?.following) {
    await client.post("com.atproto.repo.createRecord", {
      repo: client.did,
      collection: "app.bsky.graph.follow",
      record: { $type: "app.bsky.graph.follow", subject: profile.did, createdAt: new Date().toISOString() },
    });
  }
  return { following: true };
}

export async function unfollowBlueskyProfile(workspaceId: string, input: Kind & { profileId: string }) {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const profile = await client.get<BlueskyAuthor>("app.bsky.actor.getProfile", { actor: input.profileId });
  if (profile.viewer?.following) await deleteRecordAt(client, profile.viewer.following, "follow");
  return { following: false };
}

const DAY = 86_400_000;

function dayKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Bluesky has no analytics API: interactions (likes, reposts, quotes,
 * replies) on the account's own posts in the period, per day, plus the
 * current follower count.
 */
export async function getBlueskyAnalytics(
  workspaceId: string,
  query: Kind & { period: "7d" | "30d" },
  now = new Date(),
): Promise<SocialAnalyticsSnapshot> {
  const client = await blueskyClientFor(workspaceId, query.accountKind);
  const [profile, feed] = await Promise.all([
    profileOf(client),
    client.get<{ feed: BlueskyFeedItem[] }>("app.bsky.feed.getAuthorFeed", {
      actor: client.did,
      limit: 100,
      filter: "posts_no_replies",
    }),
  ]);
  const own = feed.feed.filter(item => !item.reason && item.post.author.did === client.did);
  const interactions = (post: BlueskyPostView) =>
    (post.likeCount ?? 0) + (post.repostCount ?? 0) + (post.quoteCount ?? 0) + (post.replyCount ?? 0);
  return buildBasicAnalytics({
    platform: "bluesky",
    platformLabel: "Bluesky",
    accountKind: query.accountKind,
    period: query.period,
    followers: profile.followersCount ?? 0,
    now,
    posts: own.map(item => ({
      postId: blueskyId(item.post.uri),
      title: item.post.record.text ?? "",
      createdAt: item.post.record.createdAt ?? new Date(0).toISOString(),
      interactions: interactions(item.post),
    })),
  });
}

export async function repostBlueskyPost(workspaceId: string, input: Kind & { postId: string }) {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const post = await getPost(client, requireUri(input.postId));
  if (!post.viewer?.repost) {
    await client.post("com.atproto.repo.createRecord", {
      repo: client.did,
      collection: "app.bsky.feed.repost",
      record: { $type: "app.bsky.feed.repost", subject: { uri: post.uri, cid: post.cid }, createdAt: new Date().toISOString() },
    });
  }
  return { reposted: true };
}

export async function unrepostBlueskyPost(workspaceId: string, input: Kind & { postId: string }) {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const post = await getPost(client, requireUri(input.postId));
  if (post.viewer?.repost) await deleteRecordAt(client, post.viewer.repost, "repost");
  return { reposted: false };
}
