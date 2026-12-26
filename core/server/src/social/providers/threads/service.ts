import type {
  CreateSocialFeedCommentResult,
  PublishSocialPostResult,
  SocialAnalyticsSnapshot,
  SocialFeedComment,
  SocialFeedCommentsList,
  SocialFeedList,
  SocialFeedPost,
  SocialNotification,
  SocialNotificationsList,
} from "@backsteros/contracts";

import { dailySeriesFrom, insightWindows, mergeSeries, type DailySeries, type InsightsBody } from "../account-insights.js";
import { buildBasicAnalytics } from "../basic-analytics.js";
import { publicImageUrl, type PostImage } from "../publish-images.js";
import { publicVideoUrl, VIDEO_POLL_MS, VIDEO_PROCESS_TIMEOUT_MS, type PostVideo } from "../publish-video.js";
import { ThreadsApiError, threadsGraph } from "./client.js";
import { threadsTargetFor, type AccountKind, type ThreadsTarget } from "./store.js";

/** Threads' post limit. */
export const THREADS_MAX_CHARS = 500;
const PREFIX = "threads:";
const POST_FIELDS = "id,text,media_type,media_url,thumbnail_url,permalink,timestamp,children{media_type,media_url,thumbnail_url}";
const REPLY_FIELDS = "id,text,username,timestamp,permalink,is_reply_owned_by_me";
/** Posts whose like / reply counts are looked up (one insights call each). */
const COUNTED_POSTS = 10;
const UNREAD_WINDOW_MS = 24 * 60 * 60 * 1000;

export const threadsPostId = (id: string) => `${PREFIX}${id}`;

export function threadsObjectId(postId: string): string | null {
  const id = postId.startsWith(PREFIX) ? postId.slice(PREFIX.length) : postId;
  return /^\d+$/.test(id) ? id : null;
}

function requireObject(postId: string): string {
  const id = threadsObjectId(postId);
  if (!id) throw new ThreadsApiError(400, "Not a Threads post id", "bad_request");
  return id;
}

export type ThreadsMediaNode = {
  id: string;
  text?: string;
  media_type?: string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  timestamp?: string;
  children?: { data?: Array<{ media_type?: string; media_url?: string; thumbnail_url?: string }> };
};

type Counts = { likes: number; replies: number; reposts: number; quotes: number; views: number | null };

function imageOf(node: ThreadsMediaNode): string | null {
  if (node.media_type === "VIDEO") return node.thumbnail_url ?? null;
  if (node.media_type === "CAROUSEL_ALBUM") {
    const first = node.children?.data?.[0];
    return (first?.media_type === "VIDEO" ? first.thumbnail_url : first?.media_url) ?? null;
  }
  return node.media_url ?? null;
}

export function threadsToFeedPost(
  node: ThreadsMediaNode,
  author: ThreadsTarget["account"],
  accountKind: AccountKind,
  counts: Counts | null,
): SocialFeedPost {
  return {
    id: threadsPostId(node.id),
    authorName: author.name,
    authorHandle: author.handle,
    authorAvatarUrl: author.avatarUrl,
    authorFollowersCount: author.followersCount,
    platform: "threads",
    accountKind,
    body: node.text ?? "",
    imageUrl: imageOf(node),
    createdAt: node.timestamp ?? new Date(0).toISOString(),
    replyCount: counts?.replies ?? 0,
    repostCount: (counts?.reposts ?? 0) + (counts?.quotes ?? 0),
    likeCount: counts?.likes ?? 0,
    saveCount: 0,
    permalink: node.permalink ?? null,
    feed: "both",
    own: true,
  };
}

async function countsFor(target: ThreadsTarget, id: string): Promise<Counts | null> {
  try {
    const body = await threadsGraph.get<{ data?: Array<{ name: string; values?: Array<{ value?: number }> }> }>(
      `${id}/insights`,
      { metric: "views,likes,replies,reposts,quotes" },
      target.token,
    );
    const metric = (name: string) => body.data?.find(entry => entry.name === name)?.values?.[0]?.value ?? 0;
    const views = body.data?.find(entry => entry.name === "views")?.values?.[0]?.value;
    return {
      likes: metric("likes"),
      replies: metric("replies"),
      reposts: metric("reposts"),
      quotes: metric("quotes"),
      views: typeof views === "number" ? views : null,
    };
  } catch {
    return null;
  }
}

async function loadCountedPosts(target: ThreadsTarget, limit: number, counted: number) {
  const body = await threadsGraph.get<{ data?: ThreadsMediaNode[] }>("me/threads", { fields: POST_FIELDS, limit }, target.token);
  const nodes = (body.data ?? []).filter(node => node.media_type !== "REPOST_FACADE");
  const counts = await Promise.all(nodes.map((node, index) => (index < counted ? countsFor(target, node.id) : null)));
  return nodes.map((node, index) => ({
    post: threadsToFeedPost(node, target.account, target.accountKind, counts[index] ?? null),
    views: counts[index]?.views ?? null,
  }));
}

async function loadPosts(target: ThreadsTarget, limit = 25): Promise<SocialFeedPost[]> {
  return (await loadCountedPosts(target, limit, COUNTED_POSTS)).map(entry => entry.post);
}

/** Profile views per day (Threads' account-level views). */
async function threadsProfileViews(target: ThreadsTarget, days: number, now: Date): Promise<DailySeries | null> {
  const parts = await Promise.all(
    insightWindows(days, now).map(window =>
      threadsGraph
        .get<InsightsBody>(`${target.userId}/threads_insights`, { metric: "views", ...window }, target.token)
        .then(body => dailySeriesFrom(body, "views"))
        .catch(() => null),
    ),
  );
  return mergeSeries(parts);
}

export async function listThreadsFeedPosts(workspaceId: string, query: { accountKind: AccountKind }): Promise<SocialFeedList> {
  const target = await threadsTargetFor(workspaceId, query.accountKind);
  return { source: "live", platform: "threads", accountKind: query.accountKind, posts: await loadPosts(target) };
}

type ReplyNode = { id: string; text?: string; username?: string; timestamp?: string; is_reply_owned_by_me?: boolean };

export function threadsReplies(postId: string, nodes: readonly ReplyNode[]): SocialFeedComment[] {
  return nodes.map(node => ({
    id: node.id,
    postId,
    authorName: node.username ?? "threads",
    authorHandle: node.username ?? "threads",
    authorAvatarUrl: null,
    body: node.text ?? "",
    createdAt: node.timestamp ?? new Date(0).toISOString(),
    likeCount: 0,
  }));
}

async function repliesOn(target: ThreadsTarget, postId: string): Promise<ReplyNode[]> {
  const body = await threadsGraph.get<{ data?: ReplyNode[] }>(
    `${requireObject(postId)}/conversation`,
    { fields: REPLY_FIELDS, reverse: false },
    target.token,
  );
  return body.data ?? [];
}

export async function listThreadsComments(
  workspaceId: string,
  query: { accountKind: AccountKind; postId: string },
): Promise<SocialFeedCommentsList> {
  const target = await threadsTargetFor(workspaceId, query.accountKind);
  return {
    source: "live",
    platform: "threads",
    accountKind: query.accountKind,
    postId: query.postId,
    comments: threadsReplies(query.postId, await repliesOn(target, query.postId)),
  };
}

async function waitForContainer(target: ThreadsTarget, id: string, video = false) {
  const attempts = video ? Math.ceil(VIDEO_PROCESS_TIMEOUT_MS / VIDEO_POLL_MS) : 15;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const status = await threadsGraph.get<{ status?: string; error_message?: string }>(id, { fields: "status,error_message" }, target.token);
    if (status.status === "FINISHED" || status.status === "PUBLISHED") return;
    if (status.status === "ERROR" || status.status === "EXPIRED") {
      throw new ThreadsApiError(400, `Threads couldn't use that post: ${status.error_message ?? status.status}`, "threads_media");
    }
    await new Promise(resolve => setTimeout(resolve, video ? VIDEO_POLL_MS : 2000));
  }
  throw new ThreadsApiError(504, "Threads is still processing the post. Try again in a minute.", "threads_media_pending");
}

async function container(target: ThreadsTarget, params: Record<string, string | boolean | undefined>) {
  const created = await threadsGraph.post<{ id: string }>(`${target.userId}/threads`, params, target.token);
  await waitForContainer(target, created.id, params.media_type === "VIDEO");
  return created.id;
}

async function publishContainer(target: ThreadsTarget, creationId: string): Promise<string> {
  return (await threadsGraph.post<{ id: string }>(`${target.userId}/threads_publish`, { creation_id: creationId }, target.token)).id;
}

export async function publishThreadsPost(
  workspaceId: string,
  input: { accountKind: AccountKind; body: string; firstComment?: string | null; imageUrl?: string | null; images?: readonly PostImage[]; video?: PostVideo | null },
): Promise<PublishSocialPostResult> {
  const target = await threadsTargetFor(workspaceId, input.accountKind);
  const text = input.body.trim();
  if ([...text].length > THREADS_MAX_CHARS) {
    throw new ThreadsApiError(400, `Threads posts are at most ${THREADS_MAX_CHARS} characters`, "too_long");
  }
  const urls = input.images?.length
    ? await Promise.all(input.images.map(image => publicImageUrl(workspaceId, image)))
    : input.imageUrl
      ? [input.imageUrl]
      : [];
  if (!text && !urls.length && !input.video) throw new ThreadsApiError(400, "Write something to post", "bad_request");
  const creationId = input.video
    ? await container(target, { media_type: "VIDEO", video_url: await publicVideoUrl(input.video, "Threads"), text: text || undefined })
    : urls.length === 0
      ? await container(target, { media_type: "TEXT", text })
      : urls.length === 1
        ? await container(target, { media_type: "IMAGE", image_url: urls[0], text: text || undefined })
        : await container(target, {
            media_type: "CAROUSEL",
            text: text || undefined,
            children: (
              await Promise.all(urls.map(url => container(target, { media_type: "IMAGE", image_url: url, is_carousel_item: true })))
            ).join(","),
          });
  const id = await publishContainer(target, creationId);
  const firstComment = input.firstComment?.trim();
  if (firstComment) {
    await publishContainer(target, await container(target, { media_type: "TEXT", text: firstComment, reply_to_id: id }));
  }
  return {
    posts: [{ id: threadsPostId(id), platform: "threads", accountId: target.account.id, status: "published", text, postedAt: new Date().toISOString() }],
  };
}

export async function createThreadsReply(
  workspaceId: string,
  input: { accountKind: AccountKind; postId: string; body: string; parentCommentId?: string | null },
): Promise<CreateSocialFeedCommentResult> {
  const target = await threadsTargetFor(workspaceId, input.accountKind);
  const replyTo = input.parentCommentId ?? requireObject(input.postId);
  const id = await publishContainer(target, await container(target, { media_type: "TEXT", text: input.body, reply_to_id: replyTo }));
  return {
    id,
    postId: input.postId,
    authorName: target.account.name,
    authorHandle: target.account.handle,
    authorAvatarUrl: target.account.avatarUrl,
    body: input.body,
    createdAt: new Date().toISOString(),
    likeCount: 0,
  };
}

/** Deletes your own post or reply (Threads can't delete other people's replies). */
export async function deleteThreadsObject(workspaceId: string, input: { accountKind: AccountKind; id: string }) {
  const target = await threadsTargetFor(workspaceId, input.accountKind);
  await threadsGraph.delete(threadsObjectId(input.id) ?? input.id, {}, target.token);
  return { deleted: true as const };
}

export function threadsNotifications(
  replies: readonly (SocialFeedComment & { mine?: boolean })[],
  options: { ownHandle: string; now: Date },
): SocialNotification[] {
  return replies
    .filter(reply => !reply.mine && reply.authorHandle !== options.ownHandle)
    .map(reply => ({
      id: `threads:reply:${reply.id}`,
      reason: "reply" as const,
      authorName: reply.authorName,
      authorHandle: reply.authorHandle,
      authorAvatarUrl: null,
      body: reply.body || null,
      postId: reply.postId,
      createdAt: reply.createdAt,
      read: options.now.getTime() - Date.parse(reply.createdAt) > UNREAD_WINDOW_MS,
    }))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 50);
}

/** Replies from other people on your 10 most recent posts. */
export async function listThreadsNotifications(
  workspaceId: string,
  query: { accountKind: AccountKind },
  now = new Date(),
): Promise<SocialNotificationsList> {
  const target = await threadsTargetFor(workspaceId, query.accountKind);
  const posts = (await loadPosts(target, 10)).filter(post => post.replyCount > 0);
  const batches = await Promise.all(
    posts.map(async post => {
      const nodes = await repliesOn(target, post.id).catch(() => []);
      return threadsReplies(post.id, nodes).map((reply, index) => ({ ...reply, mine: Boolean(nodes[index]?.is_reply_owned_by_me) }));
    }),
  );
  return { source: "live", platform: "threads", notifications: threadsNotifications(batches.flat(), { ownHandle: target.account.handle, now }) };
}

export async function getThreadsAnalytics(
  workspaceId: string,
  query: { accountKind: AccountKind; period: "7d" | "30d" },
  now = new Date(),
): Promise<SocialAnalyticsSnapshot> {
  const target = await threadsTargetFor(workspaceId, query.accountKind);
  const days = query.period === "30d" ? 30 : 7;
  const [entries, profileViews] = await Promise.all([
    loadCountedPosts(target, 25, 25),
    threadsProfileViews(target, days, now),
  ]);
  return buildBasicAnalytics({
    platform: "threads",
    platformLabel: "Threads",
    accountKind: query.accountKind,
    period: query.period,
    followers: target.account.followersCount ?? 0,
    now,
    account: { reach: profileViews, reachLabel: "Profile views" },
    posts: entries.map(({ post, views }) => ({
      postId: post.id,
      title: post.body,
      createdAt: post.createdAt,
      interactions: post.likeCount + post.replyCount + post.repostCount,
      impressions: views,
    })),
  });
}
