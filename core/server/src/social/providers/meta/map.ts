import type { SocialFeedComment, SocialFeedPost, SocialNotification } from "@backsteros/contracts";

import type { MetaPlatform } from "./store.js";

/** Feed ids carry the platform so Firm knows the post is live (`facebook:<id>`). */
export function metaPostId(platform: MetaPlatform, id: string): string {
  return `${platform}:${id}`;
}

/** Strip the platform prefix; null when the id belongs to another platform. */
export function metaObjectId(platform: MetaPlatform, id: string): string | null {
  const prefix = `${platform}:`;
  if (id.startsWith(prefix)) return id.slice(prefix.length) || null;
  // Bare Graph ids (digits / page_post) from older clients.
  return /^[0-9_]+$/.test(id) ? id : null;
}

type Author = { name: string; handle: string; avatarUrl: string | null; followersCount: number | null };

export type FacebookPostNode = {
  id: string;
  message?: string;
  story?: string;
  created_time?: string;
  permalink_url?: string;
  full_picture?: string;
  shares?: { count?: number };
  reactions?: { summary?: { total_count?: number } };
  comments?: { summary?: { total_count?: number } };
};

export function facebookPostToFeedPost(
  post: FacebookPostNode,
  author: Author,
  accountKind: "personal" | "business",
): SocialFeedPost {
  return {
    id: metaPostId("facebook", post.id),
    authorName: author.name,
    authorHandle: author.handle,
    authorAvatarUrl: author.avatarUrl,
    authorFollowersCount: author.followersCount,
    platform: "facebook",
    accountKind,
    body: post.message ?? post.story ?? "",
    imageUrl: post.full_picture ?? null,
    createdAt: post.created_time ?? new Date(0).toISOString(),
    replyCount: post.comments?.summary?.total_count ?? 0,
    repostCount: post.shares?.count ?? 0,
    likeCount: post.reactions?.summary?.total_count ?? 0,
    saveCount: 0,
    permalink: post.permalink_url ?? null,
    feed: "both",
    own: true,
  };
}

export type InstagramMediaNode = {
  id: string;
  caption?: string;
  media_type?: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM" | string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  timestamp?: string;
  like_count?: number;
  comments_count?: number;
  children?: { data?: Array<{ media_type?: string; media_url?: string; thumbnail_url?: string }> };
};

function instagramImage(media: InstagramMediaNode): string | null {
  if (media.media_type === "VIDEO") return media.thumbnail_url ?? null;
  if (media.media_type === "CAROUSEL_ALBUM") {
    const first = media.children?.data?.[0];
    return (first?.media_type === "VIDEO" ? first.thumbnail_url : first?.media_url) ?? media.media_url ?? null;
  }
  return media.media_url ?? null;
}

export function instagramMediaToFeedPost(
  media: InstagramMediaNode,
  author: Author,
  accountKind: "personal" | "business",
): SocialFeedPost {
  return {
    id: metaPostId("instagram", media.id),
    authorName: author.name,
    authorHandle: author.handle,
    authorAvatarUrl: author.avatarUrl,
    authorFollowersCount: author.followersCount,
    platform: "instagram",
    accountKind,
    body: media.caption ?? "",
    imageUrl: instagramImage(media),
    createdAt: media.timestamp ?? new Date(0).toISOString(),
    replyCount: media.comments_count ?? 0,
    repostCount: 0,
    likeCount: media.like_count ?? 0,
    saveCount: 0,
    permalink: media.permalink ?? null,
    feed: "both",
    own: true,
  };
}

export type FacebookCommentNode = {
  id: string;
  message?: string;
  created_time?: string;
  like_count?: number;
  from?: { id?: string; name?: string; picture?: { data?: { url?: string } } };
  comments?: { data?: FacebookCommentNode[] };
};

export function flattenFacebookComments(postId: string, nodes: readonly FacebookCommentNode[]): SocialFeedComment[] {
  const out: SocialFeedComment[] = [];
  const add = (node: FacebookCommentNode) => {
    out.push({
      id: node.id,
      postId,
      authorName: node.from?.name ?? "Facebook user",
      authorHandle: node.from?.id ?? "",
      authorAvatarUrl: node.from?.picture?.data?.url ?? null,
      body: node.message ?? "",
      createdAt: node.created_time ?? new Date(0).toISOString(),
      likeCount: node.like_count ?? 0,
    });
    for (const reply of node.comments?.data ?? []) add(reply);
  };
  for (const node of nodes) add(node);
  return out;
}

export type InstagramCommentNode = {
  id: string;
  text?: string;
  timestamp?: string;
  username?: string;
  like_count?: number;
  from?: { id?: string; username?: string };
  replies?: { data?: InstagramCommentNode[] };
};

export function flattenInstagramComments(postId: string, nodes: readonly InstagramCommentNode[]): SocialFeedComment[] {
  const out: SocialFeedComment[] = [];
  const add = (node: InstagramCommentNode) => {
    const username = node.from?.username ?? node.username ?? "instagram";
    out.push({
      id: node.id,
      postId,
      authorName: username,
      authorHandle: username,
      authorAvatarUrl: null,
      body: node.text ?? "",
      createdAt: node.timestamp ?? new Date(0).toISOString(),
      likeCount: node.like_count ?? 0,
    });
    for (const reply of node.replies?.data ?? []) add(reply);
  };
  for (const node of nodes) add(node);
  return out;
}

const UNREAD_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Other people's comments as notifications, newest first (50 at most). The
 * account's own comments are left out; one from the last 24 hours is unread.
 */
export function commentNotifications(
  platform: "facebook" | "instagram",
  comments: readonly SocialFeedComment[],
  options: { ownIds: readonly (string | null | undefined)[]; now: Date },
): SocialNotification[] {
  const own = new Set(options.ownIds.filter((id): id is string => Boolean(id)));
  return comments
    .filter(comment => !own.has(comment.authorHandle))
    .map(comment => ({
      id: `${platform}:comment:${comment.id}`,
      reason: "reply" as const,
      authorName: comment.authorName,
      authorHandle: comment.authorHandle,
      authorAvatarUrl: comment.authorAvatarUrl ?? null,
      body: comment.body || null,
      postId: comment.postId,
      createdAt: comment.createdAt,
      read: options.now.getTime() - Date.parse(comment.createdAt) > UNREAD_WINDOW_MS,
    }))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 50);
}
