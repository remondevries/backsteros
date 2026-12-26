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
import { blueskyClientFor, upsertBlueskyAccount, type AccountKind } from "./store.js";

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
  if (!body) throw new BlueskyApiError(400, "Write something to post", "bad_request");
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

export async function publishBlueskyPost(
  workspaceId: string,
  input: Kind & { body: string; firstComment?: string | null },
): Promise<PublishSocialPostResult> {
  const client = await blueskyClientFor(workspaceId, input.accountKind);
  const created = await postRecord(client, input.body);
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
  if (query.q?.trim()) {
    const body = await client.get<{ posts: BlueskyPostView[]; cursor?: string }>("app.bsky.feed.searchPosts", {
      q: query.q.trim(),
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
  const days = query.period === "30d" ? 30 : 7;
  const since = now.getTime() - days * DAY;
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
  const inPeriod = own.filter(item => Date.parse(item.post.record.createdAt ?? "") >= since);
  const before = own.filter(item => {
    const at = Date.parse(item.post.record.createdAt ?? "");
    return at < since && at >= since - days * DAY;
  });

  const byDay = new Map<string, number>();
  for (const item of inPeriod) {
    const key = dayKey(new Date(item.post.record.createdAt ?? 0));
    byDay.set(key, (byDay.get(key) ?? 0) + interactions(item.post));
  }
  const series: SocialAnalyticsPoint[] = [];
  for (let index = days - 1; index >= 0; index -= 1) {
    const date = new Date(now.getTime() - index * DAY);
    const key = dayKey(date);
    series.push({
      date: key,
      label: days === 7 ? date.toLocaleDateString("en", { weekday: "short" }) : String(date.getUTCDate()),
      value: byDay.get(key) ?? 0,
    });
  }
  const total = inPeriod.reduce((sum, item) => sum + interactions(item.post), 0);
  const previous = before.reduce((sum, item) => sum + interactions(item.post), 0);
  const change = previous > 0 ? Math.round(((total - previous) / previous) * 100) : null;
  const followers = profile.followersCount ?? 0;
  const count = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

  const metrics: SocialAnalyticsMetric[] = [
    {
      id: "engagement",
      label: "Interactions",
      valueLabel: count.format(total),
      deltaLabel: change === null ? "—" : `${change >= 0 ? "+" : ""}${change}%`,
      delta: change === null || change === 0 ? "flat" : change > 0 ? "up" : "down",
      valueFormat: "count",
      series,
    },
    {
      id: "reach",
      label: "Posts",
      valueLabel: String(inPeriod.length),
      deltaLabel: `${before.length} before`,
      delta: inPeriod.length > before.length ? "up" : inPeriod.length < before.length ? "down" : "flat",
      valueFormat: "count",
      series: series.map(point => ({
        ...point,
        value: inPeriod.filter(item => dayKey(new Date(item.post.record.createdAt ?? 0)) === point.date).length,
      })),
    },
    {
      id: "followers",
      label: "Followers",
      valueLabel: count.format(followers),
      deltaLabel: "—",
      delta: "flat",
      valueFormat: "count",
      series: series.map(point => ({ ...point, value: followers })),
    },
  ];

  const top = [...inPeriod]
    .sort((a, b) => interactions(b.post) - interactions(a.post))
    .slice(0, 5)
    .map(item => ({
      id: `top:${item.post.uri}`,
      postId: blueskyId(item.post.uri),
      title: (item.post.record.text ?? "").slice(0, 80) || "Untitled post",
      platform: "bluesky" as const,
      impressionsLabel: "—",
      engagementLabel: count.format(interactions(item.post)),
      engagementRateLabel: "—",
    }));

  return {
    source: "live",
    accountKind: query.accountKind,
    period: query.period,
    platform: "bluesky",
    subtitle: `${query.accountKind === "business" ? "Business" : "Personal"} · Bluesky`,
    periodLabel: days === 7 ? "Last 7 days" : "Last 30 days",
    hasAnalyticsAccess: true,
    metrics,
    platformBreakdown: [
      {
        id: "bluesky",
        label: "Bluesky",
        impressionsLabel: "—",
        engagementLabel: count.format(total),
        followersLabel: count.format(followers),
        sharePercent: 100,
      },
    ],
    topPosts: top,
    topPostSeries: series,
    topPostTitle: top[0]?.title ?? null,
  };
}
