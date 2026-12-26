import type {
  CreateSocialFeedCommentResult,
  PublishSocialPostResult,
  SocialAnalyticsSnapshot,
  SocialDiscoverPostsList,
  SocialDiscoverSummary,
  SocialFeedComment,
  SocialFeedCommentsList,
  SocialFeedList,
  SocialFeedPost,
  SocialNotification,
  SocialNotificationsList,
} from "@backsteros/contracts";

import { buildBasicAnalytics } from "../basic-analytics.js";
import type { PostImage } from "../publish-images.js";
import { VIDEO_POLL_MS, VIDEO_PROCESS_TIMEOUT_MS, type PostVideo } from "../publish-video.js";
import { MastodonApiError, mastodonRequest } from "./client.js";
import { mastodonTargetFor, type AccountKind, type MastodonTarget } from "./store.js";

const PREFIX = "mastodon:";
const UNREAD_WINDOW_MS = 24 * 60 * 60 * 1000;

export const mastodonPostId = (id: string) => `${PREFIX}${id}`;
export function mastodonStatusId(postId: string): string | null {
  const id = postId.startsWith(PREFIX) ? postId.slice(PREFIX.length) : postId;
  return /^[0-9A-Za-z]+$/.test(id) ? id : null;
}
function requireStatus(postId: string) {
  const id = mastodonStatusId(postId);
  if (!id) throw new MastodonApiError(400, "Not a Mastodon post id", "bad_request");
  return id;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

/** Mastodon statuses are HTML; Firm shows plain text. */
export function mastodonText(html: string | null | undefined): string {
  return (html ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
      const lower = entity.toLowerCase();
      if (ENTITIES[lower] !== undefined) return ENTITIES[lower]!;
      if (lower.startsWith("#x")) return String.fromCodePoint(parseInt(lower.slice(2), 16));
      if (lower.startsWith("#")) return String.fromCodePoint(Number(lower.slice(1)));
      return match;
    })
    .trim();
}

type MastodonAccountNode = { id: string; acct: string; username: string; display_name?: string; avatar?: string };
export type MastodonStatus = {
  id: string;
  content?: string;
  created_at?: string;
  url?: string | null;
  uri?: string;
  replies_count?: number;
  reblogs_count?: number;
  favourites_count?: number;
  favourited?: boolean;
  reblog?: MastodonStatus | null;
  account?: MastodonAccountNode;
  media_attachments?: Array<{ id: string; type?: string; url?: string | null; preview_url?: string | null }>;
};

export function mastodonToFeedPost(status: MastodonStatus, author: MastodonTarget["account"], accountKind: AccountKind): SocialFeedPost {
  const media = status.media_attachments?.[0];
  return {
    id: mastodonPostId(status.id),
    authorName: author.name,
    authorHandle: author.handle,
    authorAvatarUrl: author.avatarUrl,
    authorFollowersCount: author.followersCount,
    platform: "mastodon",
    accountKind,
    body: mastodonText(status.content),
    imageUrl: media ? (media.preview_url ?? media.url ?? null) : null,
    createdAt: status.created_at ?? new Date(0).toISOString(),
    replyCount: status.replies_count ?? 0,
    repostCount: status.reblogs_count ?? 0,
    likeCount: status.favourites_count ?? 0,
    saveCount: 0,
    permalink: status.url ?? status.uri ?? null,
    feed: "both",
    own: true,
    ...(status.favourited !== undefined ? { viewerLiked: status.favourited } : {}),
  };
}

const api = <T>(target: MastodonTarget, method: "GET" | "POST" | "PUT" | "DELETE", path: string, options: Parameters<typeof mastodonRequest>[3] = {}) =>
  mastodonRequest<T>(target.instance, method, path, { ...options, token: target.token });

async function ownStatuses(target: MastodonTarget, limit = 25) {
  return api<MastodonStatus[]>(target, "GET", `/api/v1/accounts/${target.account.accountId}/statuses`, {
    query: { limit, exclude_reblogs: "true" },
  });
}

export async function listMastodonFeedPosts(workspaceId: string, query: { accountKind: AccountKind }): Promise<SocialFeedList> {
  const target = await mastodonTargetFor(workspaceId, query.accountKind);
  const statuses = await ownStatuses(target);
  return {
    source: "live",
    platform: "mastodon",
    accountKind: query.accountKind,
    posts: statuses.map(status => mastodonToFeedPost(status, target.account, query.accountKind)),
  };
}

export function mastodonComments(postId: string, statuses: readonly MastodonStatus[]): SocialFeedComment[] {
  return statuses.map(status => ({
    id: status.id,
    postId,
    authorName: status.account?.display_name?.trim() || status.account?.username || "mastodon",
    authorHandle: status.account?.acct ?? "mastodon",
    authorAvatarUrl: status.account?.avatar ?? null,
    body: mastodonText(status.content),
    createdAt: status.created_at ?? new Date(0).toISOString(),
    likeCount: status.favourites_count ?? 0,
  }));
}

export async function listMastodonComments(
  workspaceId: string,
  query: { accountKind: AccountKind; postId: string },
): Promise<SocialFeedCommentsList> {
  const target = await mastodonTargetFor(workspaceId, query.accountKind);
  const context = await api<{ descendants?: MastodonStatus[] }>(target, "GET", `/api/v1/statuses/${requireStatus(query.postId)}/context`);
  return {
    source: "live",
    platform: "mastodon",
    accountKind: query.accountKind,
    postId: query.postId,
    comments: mastodonComments(query.postId, context.descendants ?? []),
  };
}

type MediaNode = { id: string; url?: string | null };

async function uploadMedia(target: MastodonTarget, file: { bytes: Uint8Array; contentType: string; filename: string; alt?: string }) {
  const form = new FormData();
  form.set("file", new Blob([file.bytes as BlobPart], { type: file.contentType }), file.filename);
  if (file.alt) form.set("description", file.alt);
  const media = await api<MediaNode>(target, "POST", "/api/v2/media", {
    body: form,
    timeoutMs: 60_000 + Math.ceil(file.bytes.byteLength / 1_000_000) * 1000,
  });
  // 202: the server is still processing (video); wait until it has a URL.
  for (let waited = 0; !media.url && waited < VIDEO_PROCESS_TIMEOUT_MS; waited += VIDEO_POLL_MS) {
    await new Promise(resolve => setTimeout(resolve, VIDEO_POLL_MS));
    const status = await api<MediaNode>(target, "GET", `/api/v1/media/${media.id}`).catch(() => null);
    if (status?.url) return status.id;
  }
  return media.id;
}

async function postStatus(target: MastodonTarget, body: { status: string; media_ids?: string[]; in_reply_to_id?: string }) {
  return api<MastodonStatus>(target, "POST", "/api/v1/statuses", { body: { visibility: "public", ...body } });
}

export async function publishMastodonPost(
  workspaceId: string,
  input: { accountKind: AccountKind; body: string; firstComment?: string | null; images?: readonly PostImage[]; video?: PostVideo | null },
): Promise<PublishSocialPostResult> {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  const text = input.body.trim();
  const mediaIds: string[] = [];
  if (input.video) {
    mediaIds.push(await uploadMedia(target, input.video));
  } else {
    for (const image of input.images ?? []) mediaIds.push(await uploadMedia(target, image));
  }
  if (!text && !mediaIds.length) throw new MastodonApiError(400, "Write something to post", "bad_request");
  const created = await postStatus(target, { status: text, ...(mediaIds.length ? { media_ids: mediaIds } : {}) });
  const firstComment = input.firstComment?.trim();
  if (firstComment) await postStatus(target, { status: firstComment, in_reply_to_id: created.id });
  return {
    posts: [{ id: mastodonPostId(created.id), platform: "mastodon", accountId: target.account.id, status: "published", text, postedAt: new Date().toISOString() }],
  };
}

export async function createMastodonReply(
  workspaceId: string,
  input: { accountKind: AccountKind; postId: string; body: string; parentCommentId?: string | null },
): Promise<CreateSocialFeedCommentResult> {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  const replyTo = input.parentCommentId ?? requireStatus(input.postId);
  // Mention whoever we answer, like the Mastodon apps do.
  const parent = await api<MastodonStatus>(target, "GET", `/api/v1/statuses/${replyTo}`).catch(() => null);
  const mention = parent?.account && parent.account.id !== target.account.accountId ? `@${parent.account.acct} ` : "";
  const body = input.body.startsWith("@") ? input.body : `${mention}${input.body}`;
  const created = await postStatus(target, { status: body, in_reply_to_id: replyTo });
  return {
    id: created.id,
    postId: input.postId,
    authorName: target.account.name,
    authorHandle: target.account.handle,
    authorAvatarUrl: target.account.avatarUrl,
    body: mastodonText(created.content) || body,
    createdAt: created.created_at ?? new Date().toISOString(),
    likeCount: 0,
  };
}

export async function likeMastodonStatus(workspaceId: string, input: { accountKind: AccountKind; postId: string }) {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  await api<MastodonStatus>(target, "POST", `/api/v1/statuses/${requireStatus(input.postId)}/favourite`);
  return { liked: true, alreadyReacted: false, reactionType: "LIKE" };
}

export async function unlikeMastodonStatus(workspaceId: string, input: { accountKind: AccountKind; postId: string }) {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  await api(target, "POST", `/api/v1/statuses/${requireStatus(input.postId)}/unfavourite`);
  return { liked: false as const };
}

/** Deletes your own post or reply. */
export async function deleteMastodonStatus(workspaceId: string, input: { accountKind: AccountKind; id: string }) {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  await api(target, "DELETE", `/api/v1/statuses/${requireStatus(input.id)}`);
  return { deleted: true as const };
}

export async function editMastodonPost(workspaceId: string, input: { accountKind: AccountKind; postId: string; body: string }) {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  const id = requireStatus(input.postId);
  // Editing without media_ids would drop the attachments.
  const current = await api<MastodonStatus>(target, "GET", `/api/v1/statuses/${id}`);
  const media = (current.media_attachments ?? []).map(item => item.id);
  const updated = await api<MastodonStatus>(target, "PUT", `/api/v1/statuses/${id}`, {
    body: { status: input.body, ...(media.length ? { media_ids: media } : {}) },
  });
  return { id: input.postId, body: mastodonText(updated.content) || input.body };
}

type NotificationNode = {
  id: string;
  type: string;
  created_at: string;
  account?: MastodonAccountNode;
  status?: MastodonStatus | null;
};

const REASONS: Record<string, SocialNotification["reason"]> = {
  mention: "mention",
  favourite: "like",
  reblog: "repost",
  follow: "follow",
  quote: "quote",
};

export function mastodonNotifications(nodes: readonly NotificationNode[], now: Date): SocialNotification[] {
  return nodes.map(node => {
    const isReply = node.type === "mention" && Boolean(node.status && (node.status as { in_reply_to_id?: string }).in_reply_to_id);
    return {
      id: `mastodon:notification:${node.id}`,
      reason: isReply ? "reply" : (REASONS[node.type] ?? "other"),
      authorName: node.account?.display_name?.trim() || node.account?.username || "mastodon",
      authorHandle: node.account?.acct ?? "mastodon",
      authorAvatarUrl: node.account?.avatar ?? null,
      body: node.type === "mention" || node.type === "quote" ? mastodonText(node.status?.content) || null : null,
      postId: node.status ? mastodonPostId(node.status.id) : null,
      createdAt: node.created_at,
      read: now.getTime() - Date.parse(node.created_at) > UNREAD_WINDOW_MS,
    };
  });
}

export async function listMastodonNotifications(
  workspaceId: string,
  query: { accountKind: AccountKind },
  now = new Date(),
): Promise<SocialNotificationsList> {
  const target = await mastodonTargetFor(workspaceId, query.accountKind);
  const nodes = await api<NotificationNode[]>(target, "GET", "/api/v1/notifications", { query: { limit: 40 } });
  return { source: "live", platform: "mastodon", notifications: mastodonNotifications(nodes, now) };
}

export async function getMastodonAnalytics(
  workspaceId: string,
  query: { accountKind: AccountKind; period: "7d" | "30d" },
  now = new Date(),
): Promise<SocialAnalyticsSnapshot> {
  const target = await mastodonTargetFor(workspaceId, query.accountKind);
  const [statuses, me] = await Promise.all([
    ownStatuses(target, 40),
    api<{ followers_count?: number }>(target, "GET", "/api/v1/accounts/verify_credentials").catch(() => null),
  ]);
  return buildBasicAnalytics({
    platform: "mastodon",
    platformLabel: "Mastodon",
    accountKind: query.accountKind,
    period: query.period,
    followers: me?.followers_count ?? target.account.followersCount ?? 0,
    now,
    posts: statuses.map(status => ({
      postId: mastodonPostId(status.id),
      title: mastodonText(status.content),
      createdAt: status.created_at ?? new Date(0).toISOString(),
      interactions: (status.favourites_count ?? 0) + (status.replies_count ?? 0) + (status.reblogs_count ?? 0),
    })),
  });
}

// --- Explore: other people's posts, hashtags, trending, follow, boost -------

type ExploreStatus = MastodonStatus & {
  reblogged?: boolean;
  account?: MastodonAccountNode & { followers_count?: number; note?: string };
};

/** Anyone's status as a feed post; a boost shows the boosted status. */
export function mastodonStatusToPost(raw: ExploreStatus, context: { accountKind: AccountKind; ownId: string }): SocialFeedPost {
  const status = (raw.reblog as ExploreStatus | null | undefined) ?? raw;
  const author = status.account;
  const media = status.media_attachments?.[0];
  return {
    id: mastodonPostId(status.id),
    authorName: author?.display_name?.trim() || author?.username || "mastodon",
    authorHandle: author?.acct ?? "mastodon",
    authorAvatarUrl: author?.avatar ?? null,
    authorFollowersCount: author?.followers_count ?? null,
    platform: "mastodon",
    accountKind: context.accountKind,
    body: mastodonText(status.content),
    imageUrl: media ? (media.preview_url ?? media.url ?? null) : null,
    createdAt: status.created_at ?? new Date(0).toISOString(),
    replyCount: status.replies_count ?? 0,
    repostCount: status.reblogs_count ?? 0,
    likeCount: status.favourites_count ?? 0,
    saveCount: 0,
    permalink: status.url ?? status.uri ?? null,
    feed: "both",
    viewerLiked: Boolean(status.favourited),
    viewerReposted: Boolean(status.reblogged),
    own: author?.id === context.ownId,
  };
}

function uniquePosts(posts: SocialFeedPost[]) {
  const seen = new Set<string>();
  return posts.filter(post => (seen.has(post.id) ? false : (seen.add(post.id), true)));
}

/** Search (`#tag` for a hashtag timeline, words for status search) or the home timeline. */
export async function listMastodonDiscoverPosts(
  workspaceId: string,
  query: { accountKind: AccountKind; q?: string; cursor?: string },
): Promise<SocialDiscoverPostsList> {
  const target = await mastodonTargetFor(workspaceId, query.accountKind);
  const context = { accountKind: query.accountKind, ownId: target.account.accountId };
  const q = query.q?.trim() ?? "";
  const tagTimeline = async (tag: string) =>
    api<ExploreStatus[]>(target, "GET", `/api/v1/timelines/tag/${encodeURIComponent(tag)}`, { query: { limit: 30, max_id: query.cursor } });
  let statuses: ExploreStatus[];
  let nextCursor: string | null;
  if (q.startsWith("@") && q.length > 1) {
    // An account (`@user` on your server, `@user@server` elsewhere): its profile and posts.
    const acct = q.slice(1);
    const account =
      (await api<MastodonProfile>(target, "GET", "/api/v1/accounts/lookup", { query: { acct } }).catch(() => null)) ??
      (await api<{ accounts?: MastodonProfile[] }>(target, "GET", "/api/v2/search", { query: { q: `@${acct}`, type: "accounts", resolve: "true", limit: 1 } }))
        .accounts?.[0];
    if (!account) throw new MastodonApiError(404, `No Mastodon account @${acct}`, "not_found");
    const [posts, relation] = await Promise.all([
      api<ExploreStatus[]>(target, "GET", `/api/v1/accounts/${account.id}/statuses`, { query: { limit: 30, exclude_reblogs: "true", max_id: query.cursor } }),
      api<Array<{ following?: boolean }>>(target, "GET", "/api/v1/accounts/relationships", { query: { "id[]": account.id } }).catch(() => []),
    ]);
    return {
      source: "live",
      platform: "mastodon",
      profile: {
        id: account.id,
        name: account.display_name?.trim() || account.username,
        handle: account.acct,
        avatarUrl: account.avatar ?? null,
        bio: mastodonText(account.note) || null,
        followersCount: account.followers_count ?? null,
        postsCount: account.statuses_count ?? null,
        following: Boolean(relation[0]?.following),
      },
      posts: uniquePosts(posts.map(status => mastodonStatusToPost(status, context))),
      cursor: posts.at(-1)?.id ?? null,
    };
  }
  if (!q) {
    statuses = await api<ExploreStatus[]>(target, "GET", "/api/v1/timelines/home", { query: { limit: 30, max_id: query.cursor } });
    nextCursor = statuses.at(-1)?.id ?? null;
  } else if (q.startsWith("#") || /^[\p{L}\p{N}_]+$/u.test(q)) {
    // A hashtag, or one word: show that hashtag's timeline, then matching posts if there are none.
    statuses = await tagTimeline(q.replace(/^#/, ""));
    nextCursor = statuses.at(-1)?.id ?? null;
    if (!statuses.length && !q.startsWith("#") && !query.cursor) {
      const found = await api<{ statuses?: ExploreStatus[] }>(target, "GET", "/api/v2/search", { query: { q, type: "statuses", limit: 30 } });
      statuses = found.statuses ?? [];
      nextCursor = null;
    }
  } else {
    const offset = Number(query.cursor ?? 0) || 0;
    const found = await api<{ statuses?: ExploreStatus[] }>(target, "GET", "/api/v2/search", { query: { q, type: "statuses", limit: 30, offset } });
    statuses = found.statuses ?? [];
    nextCursor = statuses.length === 30 ? String(offset + 30) : null;
  }
  return {
    source: "live",
    platform: "mastodon",
    posts: uniquePosts(statuses.map(status => mastodonStatusToPost(status, context))),
    cursor: nextCursor,
  };
}

type MastodonProfile = MastodonAccountNode & { note?: string; followers_count?: number; statuses_count?: number };
type TagTrend = { name: string; url?: string; history?: Array<{ uses?: string; accounts?: string }> };
type Suggestion = { account?: MastodonAccountNode & { note?: string } };

export async function getMastodonDiscoverSummary(workspaceId: string, query: { accountKind: AccountKind }): Promise<SocialDiscoverSummary> {
  const target = await mastodonTargetFor(workspaceId, query.accountKind);
  const [tags, suggestions] = await Promise.all([
    api<TagTrend[]>(target, "GET", "/api/v1/trends/tags", { query: { limit: 6 } }).catch(() => [] as TagTrend[]),
    api<Suggestion[]>(target, "GET", "/api/v2/suggestions", { query: { limit: 5 } }).catch(() => [] as Suggestion[]),
  ]);
  return {
    source: "live",
    platform: "mastodon",
    trending: tags.map(tag => {
      const people = Number(tag.history?.[0]?.accounts ?? 0);
      return { id: tag.name, title: `#${tag.name}`, description: people ? `${people} people today` : null, url: tag.url ?? null };
    }),
    suggestions: suggestions.flatMap(item =>
      item.account
        ? [{
            id: item.account.id,
            name: item.account.display_name?.trim() || item.account.username,
            handle: item.account.acct,
            bio: mastodonText(item.account.note) || null,
            avatarUrl: item.account.avatar ?? null,
            following: false,
          }]
        : [],
    ),
  };
}

const requireAccountId = (id: string) => {
  if (!/^[0-9A-Za-z]+$/.test(id)) throw new MastodonApiError(400, "Not a Mastodon account id", "bad_request");
  return id;
};

export async function followMastodonProfile(workspaceId: string, input: { accountKind: AccountKind; profileId: string }) {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  await api(target, "POST", `/api/v1/accounts/${requireAccountId(input.profileId)}/follow`);
  return { following: true };
}

export async function unfollowMastodonProfile(workspaceId: string, input: { accountKind: AccountKind; profileId: string }) {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  await api(target, "POST", `/api/v1/accounts/${requireAccountId(input.profileId)}/unfollow`);
  return { following: false };
}

/** Boost (Mastodon's repost). */
export async function boostMastodonStatus(workspaceId: string, input: { accountKind: AccountKind; postId: string }) {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  await api(target, "POST", `/api/v1/statuses/${requireStatus(input.postId)}/reblog`);
  return { reposted: true };
}

export async function unboostMastodonStatus(workspaceId: string, input: { accountKind: AccountKind; postId: string }) {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  await api(target, "POST", `/api/v1/statuses/${requireStatus(input.postId)}/unreblog`);
  return { reposted: false };
}
