import type {
  SocialDiscoverPostsList,
  SocialDiscoverSummary,
  CreateSocialFeedCommentResult,
  PublishSocialPostResult,
  SocialAnalyticsSnapshot,
  SocialFeedCommentsList,
  SocialFeedList,
  SocialFeedComment,
  SocialFeedPostReactionsList,
  SocialNotificationsList,
} from "@backsteros/contracts";

import {
  dailySeriesFrom,
  insightWindows,
  mergeSeries,
  type AccountInsights,
  type DailySeries,
  type InsightsBody,
} from "../account-insights.js";
import { buildBasicAnalytics } from "../basic-analytics.js";
import { publicVideoUrl, VIDEO_POLL_MS, VIDEO_PROCESS_TIMEOUT_MS, type PostVideo } from "../publish-video.js";
import { isR2Configured } from "../../../lib/r2-object-store.js";
import { publicImageUrl, type PostImage } from "../publish-images.js";
import { MetaApiError, metaGraph } from "./client.js";
import { mentionNotifications, storedMentions } from "./webhook.js";
import {
  commentNotifications,
  facebookPostToFeedPost,
  flattenFacebookComments,
  flattenInstagramComments,
  instagramMediaToFeedPost,
  metaObjectId,
  metaPostId,
  type FacebookCommentNode,
  type FacebookPostNode,
  type InstagramCommentNode,
  type InstagramMediaNode,
} from "./map.js";
import { metaTargetFor, type AccountKind, type MetaPlatform, type MetaTarget } from "./store.js";

type Input = { platform: MetaPlatform; accountKind: AccountKind };

const LABEL: Record<MetaPlatform, string> = { facebook: "Facebook", instagram: "Instagram" };
const INSTAGRAM_CAPTION_MAX = 2200;

const FB_POST_FIELDS =
  "id,message,story,created_time,permalink_url,full_picture,shares," +
  "reactions.summary(true).limit(0),comments.summary(true).limit(0)";
const IG_MEDIA_FIELDS =
  "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count," +
  "children{media_type,media_url,thumbnail_url}";
const FB_COMMENT_FIELDS = "id,message,created_time,like_count,from{id,name,picture{url}}";
const IG_COMMENT_FIELDS = "id,text,timestamp,username,like_count,from{id,username}";

function objectIdOf(platform: MetaPlatform, id: string, what = "post"): string {
  const objectId = metaObjectId(platform, id);
  if (!objectId) throw new MetaApiError(400, `Not a ${LABEL[platform]} ${what} id`, "bad_request");
  return objectId;
}

function author(target: MetaTarget) {
  return {
    name: target.account.name,
    handle: target.account.handle,
    avatarUrl: target.account.avatarUrl,
    followersCount: target.account.followersCount,
  };
}

function refuse(platform: MetaPlatform, message: string): never {
  throw new MetaApiError(400, message, `${platform}_unsupported`);
}

async function loadPosts(target: MetaTarget, limit = 25) {
  if (target.platform === "facebook") {
    const body = await metaGraph.get<{ data?: FacebookPostNode[] }>(
      `${target.objectId}/published_posts`,
      { fields: FB_POST_FIELDS, limit },
      target.auth,
    );
    return (body.data ?? []).map(post => facebookPostToFeedPost(post, author(target), target.accountKind));
  }
  const body = await metaGraph.get<{ data?: InstagramMediaNode[] }>(
    `${target.objectId}/media`,
    { fields: IG_MEDIA_FIELDS, limit },
    target.auth,
  );
  return (body.data ?? []).map(media => instagramMediaToFeedPost(media, author(target), target.accountKind));
}

/** The Page's or Instagram account's own recent posts. */
export async function listMetaFeedPosts(workspaceId: string, query: Input): Promise<SocialFeedList> {
  const target = await metaTargetFor(workspaceId, query.platform, query.accountKind);
  return {
    source: "live",
    platform: query.platform,
    accountKind: query.accountKind,
    posts: await loadPosts(target),
  };
}

export async function listMetaComments(
  workspaceId: string,
  query: Input & { postId: string },
): Promise<SocialFeedCommentsList> {
  const target = await metaTargetFor(workspaceId, query.platform, query.accountKind);
  const objectId = objectIdOf(query.platform, query.postId);
  const comments =
    query.platform === "facebook"
      ? flattenFacebookComments(
          query.postId,
          (
            await metaGraph.get<{ data?: FacebookCommentNode[] }>(
              `${objectId}/comments`,
              {
                fields: `${FB_COMMENT_FIELDS},comments.limit(25){${FB_COMMENT_FIELDS}}`,
                filter: "toplevel",
                order: "chronological",
                limit: 50,
              },
              target.auth,
            )
          ).data ?? [],
        )
      : flattenInstagramComments(
          query.postId,
          (
            await metaGraph.get<{ data?: InstagramCommentNode[] }>(
              `${objectId}/comments`,
              { fields: `${IG_COMMENT_FIELDS},replies{${IG_COMMENT_FIELDS}}`, limit: 50 },
              target.auth,
            )
          ).data ?? [],
        );
  return { source: "live", platform: query.platform, accountKind: query.accountKind, postId: query.postId, comments };
}

export async function listMetaReactions(
  workspaceId: string,
  query: Input & { postId: string; limit?: number },
): Promise<SocialFeedPostReactionsList> {
  const base = { source: "live" as const, platform: query.platform, accountKind: query.accountKind, postId: query.postId };
  // Instagram exposes like counts only, not who liked.
  if (query.platform === "instagram") return { ...base, reactions: [] };
  const target = await metaTargetFor(workspaceId, query.platform, query.accountKind);
  const body = await metaGraph.get<{
    data?: Array<{ id: string; name?: string; type?: string; pic?: string; link?: string }>;
  }>(
    `${objectIdOf("facebook", query.postId)}/reactions`,
    { fields: "id,name,type,pic,link", limit: query.limit ?? 50 },
    target.auth,
  );
  return {
    ...base,
    reactions: (body.data ?? []).map(entry => ({
      id: entry.id,
      reactionType: entry.type ?? "LIKE",
      name: entry.name ?? "Facebook user",
      headline: null,
      profileUrl: entry.link ?? null,
      avatarUrl: entry.pic ?? null,
    })),
  };
}

/** Recent posts checked for comments. */
const NOTIFY_POSTS = 10;

async function commentsOn(target: MetaTarget, postId: string): Promise<SocialFeedComment[]> {
  const objectId = objectIdOf(target.platform, postId);
  if (target.platform === "facebook") {
    const body = await metaGraph.get<{ data?: FacebookCommentNode[] }>(
      `${objectId}/comments`,
      { fields: FB_COMMENT_FIELDS, filter: "stream", order: "reverse_chronological", limit: 25 },
      target.auth,
    );
    return flattenFacebookComments(postId, body.data ?? []);
  }
  const body = await metaGraph.get<{ data?: InstagramCommentNode[] }>(
    `${objectId}/comments`,
    { fields: `${IG_COMMENT_FIELDS},replies{${IG_COMMENT_FIELDS}}`, limit: 25 },
    target.auth,
  );
  return flattenInstagramComments(postId, body.data ?? []);
}

/**
 * Pages and Instagram have no notifications feed, so this lists other
 * people's comments on the account's recent posts, newest first. A comment
 * from the last 24 hours shows as unread.
 */
export async function listMetaNotifications(
  workspaceId: string,
  query: Input,
  now = new Date(),
): Promise<SocialNotificationsList> {
  const target = await metaTargetFor(workspaceId, query.platform, query.accountKind);
  const posts = (await loadPosts(target, NOTIFY_POSTS)).filter(post => post.replyCount > 0);
  const batches = await Promise.all(posts.map(post => commentsOn(target, post.id).catch(() => [])));
  const comments = commentNotifications(query.platform, batches.flat(), {
    ownIds: [target.objectId, target.pageId, target.account.handle],
    now,
  });
  // Instagram @mentions arrive by webhook and are kept per account.
  const mentions =
    query.platform === "instagram" ? mentionNotifications(await storedMentions(workspaceId, query.accountKind).catch(() => []), now) : [];
  return {
    source: "live",
    platform: query.platform,
    notifications: [...mentions, ...comments].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
  };
}

async function waitForInstagramContainer(target: MetaTarget, containerId: string, video = false) {
  const attempts = video ? Math.ceil(VIDEO_PROCESS_TIMEOUT_MS / VIDEO_POLL_MS) : 10;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const status = await metaGraph.get<{ status_code?: string; status?: string }>(
      containerId,
      { fields: "status_code,status" },
      target.auth,
    );
    if (status.status_code === "FINISHED" || status.status_code === "PUBLISHED") return;
    if (status.status_code === "ERROR" || status.status_code === "EXPIRED") {
      throw new MetaApiError(
        400,
        `Instagram couldn't use that ${video ? "video" : "image"}: ${status.status ?? status.status_code}`,
        "instagram_media",
      );
    }
    await new Promise(resolve => setTimeout(resolve, video ? VIDEO_POLL_MS : 1500));
  }
  throw new MetaApiError(504, "Instagram is still processing the image. Try again in a minute.", "instagram_media_pending");
}

async function publishFacebookPhotos(target: MetaTarget, body: string, images: readonly PostImage[]) {
  const file = (image: PostImage) => ({ bytes: image.bytes, contentType: image.contentType, filename: image.filename });
  if (images.length === 1 && images[0]) {
    const photo = await metaGraph.upload<{ id: string; post_id?: string }>(
      `${target.objectId}/photos`,
      { message: body || undefined, published: true },
      file(images[0]),
      target.auth,
    );
    return photo.post_id ?? photo.id;
  }
  // Several photos: upload each unpublished, then one post that holds them.
  const params: Record<string, string> = {};
  for (const [index, image] of images.entries()) {
    const photo = await metaGraph.upload<{ id: string }>(
      `${target.objectId}/photos`,
      { published: false },
      file(image),
      target.auth,
    );
    params[`attached_media[${index}]`] = JSON.stringify({ media_fbid: photo.id });
  }
  return (
    await metaGraph.post<{ id: string }>(`${target.objectId}/feed`, { ...params, message: body || undefined }, target.auth)
  ).id;
}

async function instagramContainer(target: MetaTarget, params: Record<string, string | boolean | undefined>) {
  const container = await metaGraph.post<{ id: string }>(`${target.objectId}/media`, params, target.auth);
  await waitForInstagramContainer(target, container.id, params.media_type === "REELS");
  return container.id;
}

export async function publishMetaPost(
  workspaceId: string,
  input: Input & {
    body: string;
    firstComment?: string | null;
    imageUrl?: string | null;
    images?: readonly PostImage[];
    video?: PostVideo | null;
  },
): Promise<PublishSocialPostResult> {
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  const body = input.body.trim();
  const images = input.images ?? [];
  const video = input.video ?? null;
  let objectId: string;
  if (video && input.platform === "instagram") {
    if ([...body].length > INSTAGRAM_CAPTION_MAX) {
      refuse("instagram", `Instagram captions are at most ${INSTAGRAM_CAPTION_MAX} characters`);
    }
    const creationId = await instagramContainer(target, {
      media_type: "REELS",
      video_url: await publicVideoUrl(video, "Instagram"),
      caption: body || undefined,
      share_to_feed: true,
    });
    objectId = (
      await metaGraph.post<{ id: string }>(`${target.objectId}/media_publish`, { creation_id: creationId }, target.auth)
    ).id;
  } else if (video) {
    // Facebook: a link when R2 is set up (no upload through core), else the file itself.
    const uploaded = isR2Configured()
      ? await metaGraph.post<{ id: string; post_id?: string }>(
          `${target.objectId}/videos`,
          { file_url: await publicVideoUrl(video, "Facebook"), description: body || undefined, published: true },
          target.auth,
        )
      : await metaGraph.upload<{ id: string; post_id?: string }>(
          `${target.objectId}/videos`,
          { description: body || undefined, published: true },
          { bytes: video.bytes, contentType: video.contentType, filename: video.filename },
          target.auth,
        );
    objectId = uploaded.post_id ?? uploaded.id;
  } else if (input.platform === "facebook") {
    if (images.length) {
      objectId = await publishFacebookPhotos(target, body, images);
    } else if (input.imageUrl) {
      const photo = await metaGraph.post<{ id: string; post_id?: string }>(
        `${target.objectId}/photos`,
        { url: input.imageUrl, message: body || undefined, published: true },
        target.auth,
      );
      objectId = photo.post_id ?? photo.id;
    } else {
      if (!body) refuse("facebook", "Write something to post");
      objectId = (await metaGraph.post<{ id: string }>(`${target.objectId}/feed`, { message: body }, target.auth)).id;
    }
  } else {
    if (!images.length && !input.imageUrl) {
      refuse("instagram", "Instagram posts need an image. Add one to the post.");
    }
    if ([...body].length > INSTAGRAM_CAPTION_MAX) {
      refuse("instagram", `Instagram captions are at most ${INSTAGRAM_CAPTION_MAX} characters`);
    }
    const urls = images.length
      ? await Promise.all(images.map(image => publicImageUrl(workspaceId, image)))
      : [input.imageUrl as string];
    const caption = body || undefined;
    const creationId =
      urls.length === 1
        ? await instagramContainer(target, { image_url: urls[0], caption })
        : await instagramContainer(target, {
            media_type: "CAROUSEL",
            caption,
            children: (
              await Promise.all(urls.map(url => instagramContainer(target, { image_url: url, is_carousel_item: true })))
            ).join(","),
          });
    objectId = (
      await metaGraph.post<{ id: string }>(`${target.objectId}/media_publish`, { creation_id: creationId }, target.auth)
    ).id;
  }
  const firstComment = input.firstComment?.trim();
  if (firstComment) {
    await metaGraph.post(`${objectId}/comments`, { message: firstComment }, target.auth);
  }
  return {
    posts: [
      {
        id: metaPostId(input.platform, objectId),
        platform: input.platform,
        accountId: target.account.id,
        status: "published",
        text: body,
        postedAt: new Date().toISOString(),
      },
    ],
  };
}

export async function editMetaPost(workspaceId: string, input: Input & { postId: string; body: string }) {
  if (input.platform === "instagram") {
    refuse("instagram", "Instagram posts can't be edited. Delete it and post again.");
  }
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  await metaGraph.post(objectIdOf("facebook", input.postId), { message: input.body }, target.auth);
  return { id: input.postId, body: input.body };
}

export async function deleteMetaPost(workspaceId: string, input: Input & { postId: string }) {
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  await metaGraph.delete(objectIdOf(input.platform, input.postId), {}, target.auth);
  return { deleted: true as const };
}

/** Like as the Page. Instagram has no like API. */
export async function likeMetaObject(workspaceId: string, input: Input & { postId: string }, what = "post") {
  if (input.platform === "instagram") refuse("instagram", "Instagram doesn't allow likes through its API.");
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  const objectId = what === "comment" ? input.postId : objectIdOf("facebook", input.postId);
  await metaGraph.post(`${objectId}/likes`, {}, target.auth);
  return { liked: true, reactionType: "LIKE" };
}

export async function unlikeMetaObject(workspaceId: string, input: Input & { postId: string }, what = "post") {
  if (input.platform === "instagram") refuse("instagram", "Instagram doesn't allow likes through its API.");
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  const objectId = what === "comment" ? input.postId : objectIdOf("facebook", input.postId);
  await metaGraph.delete(`${objectId}/likes`, {}, target.auth);
  return { liked: false as const };
}

export async function createMetaComment(
  workspaceId: string,
  input: Input & { postId: string; body: string; parentCommentId?: string | null },
): Promise<CreateSocialFeedCommentResult> {
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  const postObject = objectIdOf(input.platform, input.postId);
  const created =
    input.platform === "instagram" && input.parentCommentId
      ? await metaGraph.post<{ id: string }>(`${input.parentCommentId}/replies`, { message: input.body }, target.auth)
      : await metaGraph.post<{ id: string }>(
          `${input.parentCommentId ?? postObject}/comments`,
          { message: input.body },
          target.auth,
        );
  return {
    id: created.id,
    postId: input.postId,
    authorName: target.account.name,
    authorHandle: target.account.handle,
    authorAvatarUrl: target.account.avatarUrl,
    body: input.body,
    createdAt: new Date().toISOString(),
    likeCount: 0,
  };
}

export async function deleteMetaComment(workspaceId: string, input: Input & { commentId: string }) {
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  await metaGraph.delete(input.commentId, {}, target.auth);
  return { deleted: true as const };
}

/** One insights metric over the period and the one before (null when Meta refuses it). */
async function metaDaily(
  target: MetaTarget,
  metric: string,
  days: number,
  now: Date,
  extra: Record<string, string> = {},
): Promise<DailySeries | null> {
  const parts = await Promise.all(
    insightWindows(days, now).map(window =>
      metaGraph
        .get<InsightsBody>(`${target.objectId}/insights`, { metric, period: "day", ...extra, ...window }, target.auth)
        .then(body => dailySeriesFrom(body, metric))
        .catch(() => null),
    ),
  );
  return mergeSeries(parts);
}

async function metaAccountInsights(target: MetaTarget, days: number, now: Date): Promise<AccountInsights> {
  if (target.platform === "facebook") {
    const [views, reach, follows] = await Promise.all([
      metaDaily(target, "page_media_view", days, now),
      metaDaily(target, "page_total_media_view_unique", days, now),
      metaDaily(target, "page_daily_follows_unique", days, now),
    ]);
    return { views, reach, reachLabel: "Viewers", followerGains: follows };
  }
  const [reach, follows] = await Promise.all([
    metaDaily(target, "reach", days, now, { metric_type: "time_series" }),
    metaDaily(target, "follower_count", days, now),
  ]);
  return { reach, reachLabel: "Accounts reached", followerGains: follows };
}

/** Views per Instagram post (media insights), for posts in the period. */
async function instagramPostViews(target: MetaTarget, postIds: readonly string[]): Promise<Map<string, number>> {
  const views = new Map<string, number>();
  await Promise.all(
    postIds.slice(0, 25).map(async postId => {
      const id = metaObjectId("instagram", postId);
      if (!id) return;
      try {
        const body = await metaGraph.get<{ data?: Array<{ name: string; values?: Array<{ value?: number }>; total_value?: { value?: number } }> }>(
          `${id}/insights`,
          { metric: "views" },
          target.auth,
        );
        const entry = body.data?.find(item => item.name === "views");
        const value = entry?.total_value?.value ?? entry?.values?.[0]?.value;
        if (typeof value === "number") views.set(postId, value);
      } catch {
        /* older posts or stories without insights */
      }
    }),
  );
  return views;
}

export async function getMetaAnalytics(
  workspaceId: string,
  query: Input & { period: "7d" | "30d" },
  now = new Date(),
): Promise<SocialAnalyticsSnapshot> {
  const target = await metaTargetFor(workspaceId, query.platform, query.accountKind);
  const days = query.period === "30d" ? 30 : 7;
  const [posts, account] = await Promise.all([loadPosts(target, 100), metaAccountInsights(target, days, now)]);
  const since = now.getTime() - days * 24 * 60 * 60 * 1000;
  const recent = posts.filter(post => Date.parse(post.createdAt) >= since).map(post => post.id);
  const postViews = query.platform === "instagram" ? await instagramPostViews(target, recent) : new Map<string, number>();
  return buildBasicAnalytics({
    platform: query.platform,
    platformLabel: LABEL[query.platform],
    accountKind: query.accountKind,
    period: query.period,
    followers: target.account.followersCount ?? 0,
    account,
    now,
    posts: posts.map(post => ({
      postId: post.id,
      title: post.body,
      createdAt: post.createdAt,
      interactions: post.likeCount + post.replyCount + post.repostCount,
      impressions: postViews.get(post.id) ?? null,
    })),
  });
}

// --- Instagram Explore: Business Discovery and posts you're tagged in -------

const IG_OTHER_MEDIA_FIELDS = "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count";
const IG_EXPLORE_PAGE = 24;
const IG_USERNAME = /^[A-Za-z0-9._]{1,30}$/;

type DiscoveredAccount = {
  username?: string;
  name?: string;
  profile_picture_url?: string;
  followers_count?: number;
  media_count?: number;
  media?: { data?: InstagramMediaNode[]; paging?: { cursors?: { after?: string } } };
};
/** Hashtag media carries no author: Meta hides who posted it. */
const IG_HASHTAG_MEDIA_FIELDS = "id,caption,media_type,media_url,permalink,timestamp,like_count,comments_count";
const IG_HASHTAG = /^[\p{L}\p{N}_]{1,100}$/u;

async function instagramHashtagPosts(target: MetaTarget, accountKind: AccountKind, tag: string, cursor?: string): Promise<SocialDiscoverPostsList> {
  if (!IG_HASHTAG.test(tag)) refuse("instagram", "Enter one hashtag, like #design");
  if (cursor && !/^[A-Za-z0-9_=-]{1,500}$/.test(cursor)) refuse("instagram", "Invalid page cursor");
  const found = await metaGraph.get<{ data?: Array<{ id: string }> }>(
    "ig_hashtag_search",
    { user_id: target.objectId, q: tag },
    target.auth,
  );
  const hashtagId = found.data?.[0]?.id;
  if (!hashtagId) throw new MetaApiError(404, `No Instagram posts for #${tag}`, "not_found");
  const media = await metaGraph.get<{ data?: InstagramMediaNode[]; paging?: { cursors?: { after?: string } } }>(
    `${hashtagId}/top_media`,
    { user_id: target.objectId, fields: IG_HASHTAG_MEDIA_FIELDS, limit: IG_EXPLORE_PAGE, after: cursor },
    target.auth,
  );
  const who = { name: `#${tag}`, handle: `#${tag}`, avatarUrl: null, followersCount: null };
  return {
    source: "live",
    platform: "instagram",
    profile: null,
    posts: (media.data ?? []).map(item => ({ ...instagramMediaToFeedPost(item, who, accountKind), own: false })),
    cursor: media.data?.length ? (media.paging?.cursors?.after ?? null) : null,
  };
}
type TaggedMedia = InstagramMediaNode & { username?: string };

/**
 * Instagram has no home feed or search for apps. With `q` (a username) this is
 * that business or creator account's recent posts; without, posts you're tagged in.
 * Both are read-only: Meta doesn't let apps like or comment on other people's media.
 */
export async function listInstagramDiscoverPosts(
  workspaceId: string,
  query: { accountKind: AccountKind; q?: string; cursor?: string },
): Promise<SocialDiscoverPostsList> {
  const target = await metaTargetFor(workspaceId, "instagram", query.accountKind);
  const text = query.q?.trim() ?? "";
  if (text.startsWith("#")) return instagramHashtagPosts(target, query.accountKind, text.slice(1).toLowerCase(), query.cursor);
  // Instagram usernames are lowercase; Meta's lookup doesn't match other casing.
  const username = query.q?.trim().replace(/^@/, "").toLowerCase() ?? "";
  if (username) {
    if (!IG_USERNAME.test(username)) refuse("instagram", "Enter an Instagram username, like @natgeo");
    if (query.cursor && !/^[A-Za-z0-9_=-]{1,500}$/.test(query.cursor)) refuse("instagram", "Invalid page cursor");
    const media = `media${query.cursor ? `.after(${query.cursor})` : ""}.limit(${IG_EXPLORE_PAGE}){${IG_OTHER_MEDIA_FIELDS}}`;
    const body = await metaGraph
      .get<{ business_discovery?: DiscoveredAccount }>(
        target.objectId,
        { fields: `business_discovery.username(${username}){username,name,profile_picture_url,followers_count,media_count,${media}}` },
        target.auth,
      )
      .catch((error: unknown) => {
        if (error instanceof MetaApiError && error.status < 500 && ![401, 403, 429].includes(error.status)) {
          throw new MetaApiError(404, `Instagram couldn't show @${username}: ${error.message}`, "not_found");
        }
        throw error;
      });
    const account = body.business_discovery;
    if (!account) throw new MetaApiError(404, `No public business or creator account @${username} on Instagram`, "not_found");
    const who = {
      name: account.name?.trim() || account.username || username,
      handle: account.username ?? username,
      avatarUrl: account.profile_picture_url ?? null,
      followersCount: account.followers_count ?? null,
    };
    return {
      source: "live",
      platform: "instagram",
      profile: { ...who, postsCount: account.media_count ?? null },
      posts: (account.media?.data ?? []).map(item => ({ ...instagramMediaToFeedPost(item, who, query.accountKind), own: false })),
      cursor: account.media?.paging?.cursors?.after ?? null,
    };
  }
  const tagged = await metaGraph.get<{ data?: TaggedMedia[]; paging?: { cursors?: { after?: string }; next?: string } }>(
    `${target.objectId}/tags`,
    { fields: `${IG_OTHER_MEDIA_FIELDS},username`, limit: IG_EXPLORE_PAGE, after: query.cursor },
    target.auth,
  );
  return {
    source: "live",
    platform: "instagram",
    posts: (tagged.data ?? []).map(item => ({
      ...instagramMediaToFeedPost(item, { name: item.username ?? "instagram", handle: item.username ?? "instagram", avatarUrl: null, followersCount: null }, query.accountKind),
      own: false,
    })),
    cursor: tagged.data?.length ? (tagged.paging?.cursors?.after ?? null) : null,
  };
}

/** Instagram offers apps no trending topics or follow suggestions. */
export function instagramDiscoverSummary(): SocialDiscoverSummary {
  return { source: "live", platform: "instagram", trending: [], suggestions: [] };
}
