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
import type { PostVideo } from "../publish-video.js";
import { DevnullApiError, devnullRequest } from "./client.js";
import { devnullTargetFor, type AccountKind, type DevnullTarget } from "./store.js";

const PREFIX = "dev-null:";
const UNREAD_WINDOW_MS = 24 * 60 * 60 * 1000;
/** dev-null takes up to 3 JPEG, PNG or WebP images of 10 MB each. */
export const DEVNULL_MAX_IMAGES = 3;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const devnullPostId = (id: string) => `${PREFIX}${id}`;
export function devnullCommitId(postId: string): string | null {
  const id = postId.startsWith(PREFIX) ? postId.slice(PREFIX.length) : postId;
  return UUID.test(id) ? id : null;
}
function requireCommit(postId: string) {
  const id = devnullCommitId(postId);
  if (!id) throw new DevnullApiError(400, "Not a dev-null commit id", "bad_request");
  return id;
}

type Profile = { handle?: string; name?: string | null; avatar_url?: string | null };
export type DevnullCommit = {
  id: string;
  body?: string | null;
  parent_id?: string | null;
  html_url?: string | null;
  created_at?: string;
  deleted_at?: string | null;
  stars_count?: number;
  replies_count?: number;
  starred?: boolean;
  images?: Array<{ url?: string | null }>;
  author?: Profile | null;
};
type Page<T> = { data?: T[]; meta?: { next_cursor?: string | null } };

const api = <T>(target: DevnullTarget, method: "GET" | "POST" | "PUT" | "DELETE", path: string, options: Parameters<typeof devnullRequest>[3] = {}) =>
  devnullRequest<T>(target.key, method, path, options);

export function devnullToFeedPost(commit: DevnullCommit, author: DevnullTarget["account"], accountKind: AccountKind): SocialFeedPost {
  return {
    id: devnullPostId(commit.id),
    authorName: author.name,
    authorHandle: author.handle,
    authorAvatarUrl: author.avatarUrl,
    authorFollowersCount: author.followersCount,
    platform: "dev-null",
    accountKind,
    body: commit.body ?? "",
    imageUrl: commit.images?.[0]?.url ?? null,
    createdAt: commit.created_at ?? new Date(0).toISOString(),
    replyCount: commit.replies_count ?? 0,
    repostCount: 0,
    likeCount: commit.stars_count ?? 0,
    saveCount: 0,
    permalink: commit.html_url ?? null,
    feed: "both",
    own: true,
    ...(commit.starred !== undefined ? { viewerLiked: commit.starred } : {}),
  };
}

async function ownCommits(target: DevnullTarget, pages = 1) {
  const commits: DevnullCommit[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < pages; page += 1) {
    const result = await api<Page<DevnullCommit>>(target, "GET", `/api/v1/users/${encodeURIComponent(target.account.handle)}/commits`, {
      query: { cursor },
    });
    commits.push(...(result.data ?? []).filter(commit => !commit.deleted_at));
    cursor = result.meta?.next_cursor ?? undefined;
    if (!cursor) break;
  }
  return commits;
}

export async function listDevnullFeedPosts(workspaceId: string, query: { accountKind: AccountKind }): Promise<SocialFeedList> {
  const target = await devnullTargetFor(workspaceId, query.accountKind);
  const commits = await ownCommits(target);
  return {
    source: "live",
    platform: "dev-null",
    accountKind: query.accountKind,
    posts: commits.map(commit => devnullToFeedPost(commit, target.account, query.accountKind)),
  };
}

export function devnullComments(postId: string, commits: readonly DevnullCommit[]): SocialFeedComment[] {
  return commits
    .filter(commit => !commit.deleted_at)
    .map(commit => ({
      id: commit.id,
      postId,
      authorName: commit.author?.name?.trim() || commit.author?.handle || "dev-null",
      authorHandle: commit.author?.handle ?? "dev-null",
      authorAvatarUrl: commit.author?.avatar_url ?? null,
      body: commit.body ?? "",
      createdAt: commit.created_at ?? new Date(0).toISOString(),
      likeCount: commit.stars_count ?? 0,
    }));
}

export async function listDevnullComments(
  workspaceId: string,
  query: { accountKind: AccountKind; postId: string },
): Promise<SocialFeedCommentsList> {
  const target = await devnullTargetFor(workspaceId, query.accountKind);
  const replies = await api<Page<DevnullCommit>>(target, "GET", `/api/v1/commits/${requireCommit(query.postId)}/replies`);
  return {
    source: "live",
    platform: "dev-null",
    accountKind: query.accountKind,
    postId: query.postId,
    comments: devnullComments(query.postId, replies.data ?? []),
  };
}

async function commit(target: DevnullTarget, body: Record<string, unknown>, images: readonly PostImage[] = []) {
  const created = await api<{ data?: DevnullCommit }>(target, "POST", "/api/v1/commits", {
    body: images.length ? { ...body, image_descriptions: images.map(image => image.alt || null) } : body,
    images: images.map(({ bytes, contentType, filename }) => ({ bytes, contentType, filename })),
    timeoutMs: images.length ? 120_000 : undefined,
  });
  if (!created.data?.id) throw new DevnullApiError(502, "dev-null didn't confirm the commit", "devnull_bad_request");
  return created.data;
}

export async function publishDevnullPost(
  workspaceId: string,
  input: { accountKind: AccountKind; body: string; firstComment?: string | null; images?: readonly PostImage[]; video?: PostVideo | null },
): Promise<PublishSocialPostResult> {
  if (input.video) throw new DevnullApiError(400, "dev-null doesn't take videos. Post images or text.", "bad_request");
  const images = input.images ?? [];
  if (images.length > DEVNULL_MAX_IMAGES) throw new DevnullApiError(400, `dev-null takes up to ${DEVNULL_MAX_IMAGES} images`, "bad_request");
  if (images.some(image => !IMAGE_TYPES.has(image.contentType))) {
    throw new DevnullApiError(400, "dev-null takes JPEG, PNG or WebP images", "bad_request");
  }
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  const text = input.body.trim();
  if (!text && !images.length) throw new DevnullApiError(400, "Write something to post", "bad_request");
  const created = await commit(target, { body: text || null }, images);
  const firstComment = input.firstComment?.trim();
  if (firstComment) await commit(target, { body: firstComment, parent_id: created.id });
  return {
    posts: [{ id: devnullPostId(created.id), platform: "dev-null", accountId: target.account.id, status: "published", text, postedAt: new Date().toISOString() }],
  };
}

export async function createDevnullReply(
  workspaceId: string,
  input: { accountKind: AccountKind; postId: string; body: string; parentCommentId?: string | null },
): Promise<CreateSocialFeedCommentResult> {
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  const parentId = input.parentCommentId ? requireCommit(input.parentCommentId) : requireCommit(input.postId);
  const created = await commit(target, { body: input.body, parent_id: parentId });
  return {
    id: created.id,
    postId: input.postId,
    authorName: target.account.name,
    authorHandle: target.account.handle,
    authorAvatarUrl: target.account.avatarUrl,
    body: created.body ?? input.body,
    createdAt: created.created_at ?? new Date().toISOString(),
    likeCount: 0,
  };
}

/** dev-null's likes are stars. */
export async function starDevnullCommit(workspaceId: string, input: { accountKind: AccountKind; postId: string }) {
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  await api(target, "POST", `/api/v1/commits/${requireCommit(input.postId)}/star`);
  return { liked: true, alreadyReacted: false, reactionType: "LIKE" };
}

export async function unstarDevnullCommit(workspaceId: string, input: { accountKind: AccountKind; postId: string }) {
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  await api(target, "DELETE", `/api/v1/commits/${requireCommit(input.postId)}/star`);
  return { liked: false as const };
}

/** Deletes your own commit or reply. */
export async function deleteDevnullCommit(workspaceId: string, input: { accountKind: AccountKind; id: string }) {
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  await api(target, "DELETE", `/api/v1/commits/${requireCommit(input.id)}`);
  return { deleted: true as const };
}

type NotificationNode = {
  id: string;
  type: string;
  created_at: string;
  read_at?: string | null;
  actor?: Profile | null;
  commit?: DevnullCommit | null;
};

const REASONS: Record<string, SocialNotification["reason"]> = {
  followed: "follow",
  replied: "reply",
  mentioned: "mention",
  quoted: "quote",
  starred: "like",
};

export function devnullNotifications(nodes: readonly NotificationNode[], now: Date): SocialNotification[] {
  return nodes.map(node => {
    const reason = REASONS[node.type] ?? "other";
    return {
      id: `dev-null:notification:${node.id}`,
      reason,
      authorName: node.actor?.name?.trim() || node.actor?.handle || "dev-null",
      authorHandle: node.actor?.handle ?? "dev-null",
      authorAvatarUrl: node.actor?.avatar_url ?? null,
      body: reason === "reply" || reason === "mention" || reason === "quote" ? node.commit?.body || null : null,
      postId: node.commit ? devnullPostId(node.commit.parent_id ?? node.commit.id) : null,
      createdAt: node.created_at,
      // Listing marks them read on dev-null, so go by age like the other platforms.
      read: now.getTime() - Date.parse(node.created_at) > UNREAD_WINDOW_MS,
    };
  });
}

export async function listDevnullNotifications(
  workspaceId: string,
  query: { accountKind: AccountKind },
  now = new Date(),
): Promise<SocialNotificationsList> {
  const target = await devnullTargetFor(workspaceId, query.accountKind);
  const page = await api<Page<NotificationNode>>(target, "GET", "/api/v1/notifications");
  return { source: "live", platform: "dev-null", notifications: devnullNotifications(page.data ?? [], now) };
}

export async function getDevnullAnalytics(
  workspaceId: string,
  query: { accountKind: AccountKind; period: "7d" | "30d" },
  now = new Date(),
): Promise<SocialAnalyticsSnapshot> {
  const target = await devnullTargetFor(workspaceId, query.accountKind);
  const [commits, me] = await Promise.all([
    ownCommits(target, 2),
    api<{ data?: { followers_count?: number } }>(target, "GET", "/api/v1/me").catch(() => null),
  ]);
  return buildBasicAnalytics({
    platform: "dev-null",
    platformLabel: "Dev-null",
    accountKind: query.accountKind,
    period: query.period,
    followers: me?.data?.followers_count ?? target.account.followersCount ?? 0,
    now,
    posts: commits.map(item => ({
      postId: devnullPostId(item.id),
      title: item.body ?? "",
      createdAt: item.created_at ?? new Date(0).toISOString(),
      interactions: (item.stars_count ?? 0) + (item.replies_count ?? 0),
    })),
  });
}

// --- Explore: other people's commits, search, hot topics, follow ------------

type ExploreCommit = DevnullCommit & { author?: (Profile & { followers_count?: number | null }) | null };

/** Anyone's commit as a feed post. */
export function devnullCommitToPost(commit: ExploreCommit, context: { accountKind: AccountKind; ownHandle: string }): SocialFeedPost {
  const author = commit.author;
  return {
    id: devnullPostId(commit.id),
    authorName: author?.name?.trim() || author?.handle || "dev-null",
    authorHandle: author?.handle ?? "dev-null",
    authorAvatarUrl: author?.avatar_url ?? null,
    authorFollowersCount: author?.followers_count ?? null,
    platform: "dev-null",
    accountKind: context.accountKind,
    body: commit.body ?? "",
    imageUrl: commit.images?.[0]?.url ?? null,
    createdAt: commit.created_at ?? new Date(0).toISOString(),
    replyCount: commit.replies_count ?? 0,
    repostCount: 0,
    likeCount: commit.stars_count ?? 0,
    saveCount: 0,
    permalink: commit.html_url ?? null,
    feed: "both",
    viewerLiked: Boolean(commit.starred),
    own: author?.handle?.toLowerCase() === context.ownHandle.toLowerCase(),
  };
}

/** Search (3+ characters) or the log of people you follow, falling back to trending. */
export async function listDevnullDiscoverPosts(
  workspaceId: string,
  query: { accountKind: AccountKind; q?: string; cursor?: string },
): Promise<SocialDiscoverPostsList> {
  const target = await devnullTargetFor(workspaceId, query.accountKind);
  const context = { accountKind: query.accountKind, ownHandle: target.account.handle };
  const raw = query.q?.trim() ?? "";
  const toPosts = (commits: readonly ExploreCommit[] | undefined) =>
    (commits ?? []).filter(commit => !commit.deleted_at).map(commit => devnullCommitToPost(commit, context));
  if (raw.startsWith("@") && raw.length > 1) {
    // An account: its profile and commits.
    const handle = requireHandle(raw);
    const [user, page] = await Promise.all([
      api<{ data?: SuggestedUser & { followers_count?: number | null; commits_count?: number | null } }>(target, "GET", `/api/v1/users/${handle}`),
      api<Page<ExploreCommit>>(target, "GET", `/api/v1/users/${handle}/commits`, { query: { cursor: query.cursor } }),
    ]);
    const person = user.data;
    if (!person) throw new DevnullApiError(404, `No dev-null account @${handle}`, "not_found");
    return {
      source: "live",
      platform: "dev-null",
      profile: {
        id: person.handle,
        name: person.name?.trim() || person.handle,
        handle: person.handle,
        avatarUrl: person.avatar_url ?? null,
        bio: person.bio?.trim() || null,
        followersCount: person.followers_count ?? null,
        postsCount: person.commits_count ?? null,
        following: Boolean(person.is_followed),
      },
      posts: toPosts(page.data),
      cursor: page.meta?.next_cursor ?? null,
    };
  }
  // dev-null has no hashtags: `#word` searches commits for the word.
  const q = raw.replace(/^#/, "");
  if (q) {
    if ([...q].length < 3) throw new DevnullApiError(400, "Search dev-null with at least 3 characters", "bad_request");
    const found = await api<Page<ExploreCommit>>(target, "GET", "/api/v1/search/commits", { query: { q, limit: 30 } });
    return { source: "live", platform: "dev-null", posts: toPosts(found.data), cursor: null };
  }
  // The cursor remembers which log it pages through: "trending:<cursor>" or a following cursor.
  const [log, cursor] = query.cursor?.startsWith("trending:") ? ["trending", query.cursor.slice(9)] : ["following", query.cursor];
  let page = await api<Page<ExploreCommit>>(target, "GET", `/api/v1/log/${log}`, { query: { cursor: cursor || undefined } });
  let usedLog = log;
  if (log === "following" && !query.cursor && !page.data?.length) {
    page = await api<Page<ExploreCommit>>(target, "GET", "/api/v1/log/trending");
    usedLog = "trending";
  }
  const next = page.meta?.next_cursor ?? null;
  return {
    source: "live",
    platform: "dev-null",
    posts: toPosts(page.data),
    cursor: next ? (usedLog === "trending" ? `trending:${next}` : next) : null,
  };
}

type Headline = { id: string; name: string; summary?: string | null };
type SuggestedUser = { id: string; handle: string; name?: string | null; bio?: string | null; avatar_url?: string | null; is_followed?: boolean };

export async function getDevnullDiscoverSummary(workspaceId: string, query: { accountKind: AccountKind }): Promise<SocialDiscoverSummary> {
  const target = await devnullTargetFor(workspaceId, query.accountKind);
  const [headlines, people] = await Promise.all([
    api<{ data?: Headline[] }>(target, "GET", "/api/v1/headlines").catch(() => ({ data: [] as Headline[] })),
    api<{ data?: SuggestedUser[] }>(target, "GET", "/api/v1/me/suggested-users").catch(() => ({ data: [] as SuggestedUser[] })),
  ]);
  return {
    source: "live",
    platform: "dev-null",
    trending: (headlines.data ?? []).slice(0, 6).map(item => ({ id: item.id, title: item.name, description: item.summary?.trim() || null, url: null })),
    suggestions: (people.data ?? []).slice(0, 5).map(person => ({
      id: person.handle,
      name: person.name?.trim() || person.handle,
      handle: person.handle,
      bio: person.bio?.trim() || null,
      avatarUrl: person.avatar_url ?? null,
      following: Boolean(person.is_followed),
    })),
  };
}

const requireHandle = (handle: string) => {
  const clean = handle.replace(/^@/, "");
  if (!/^[A-Za-z0-9-]{1,39}$/.test(clean)) throw new DevnullApiError(400, "Not a dev-null handle", "bad_request");
  return clean;
};

export async function followDevnullProfile(workspaceId: string, input: { accountKind: AccountKind; profileId: string }) {
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  await api(target, "POST", `/api/v1/users/${requireHandle(input.profileId)}/follow`);
  return { following: true };
}

export async function unfollowDevnullProfile(workspaceId: string, input: { accountKind: AccountKind; profileId: string }) {
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  await api(target, "DELETE", `/api/v1/users/${requireHandle(input.profileId)}/follow`);
  return { following: false };
}
