import type {
  SocialFeedComment,
  SocialFeedPost,
  SocialNotification,
  SocialSuggestedProfile,
} from "@backsteros/contracts";

/** Network ids for Bluesky records: `bluesky:` + AT URI. */
export const BLUESKY_ID_PREFIX = "bluesky:";

export function blueskyId(uri: string): string {
  return `${BLUESKY_ID_PREFIX}${uri}`;
}

export function blueskyUriFromId(id: string): string | null {
  const uri = id.startsWith(BLUESKY_ID_PREFIX) ? id.slice(BLUESKY_ID_PREFIX.length) : id;
  return /^at:\/\/[^/]+\/[^/]+\/[^/]+$/.test(uri) ? uri : null;
}

/** `at://did/collection/rkey` → parts. */
export function parseAtUri(uri: string): { repo: string; collection: string; rkey: string } | null {
  const match = uri.match(/^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/);
  if (!match) return null;
  return { repo: match[1] ?? "", collection: match[2] ?? "", rkey: match[3] ?? "" };
}

export type BlueskyAuthor = {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  description?: string;
  followersCount?: number;
  viewer?: { following?: string; followedBy?: string };
  verification?: { verifiedStatus?: string };
};

type BlueskyImage = { thumb?: string; fullsize?: string; alt?: string };

export type BlueskyPostView = {
  uri: string;
  cid: string;
  author: BlueskyAuthor;
  record: {
    text?: string;
    createdAt?: string;
    reply?: { root?: { uri: string; cid: string }; parent?: { uri: string; cid: string } };
  };
  embed?: {
    $type?: string;
    images?: BlueskyImage[];
    media?: { images?: BlueskyImage[]; thumbnail?: string };
    thumbnail?: string;
    external?: { thumb?: string; title?: string };
  };
  replyCount?: number;
  repostCount?: number;
  likeCount?: number;
  quoteCount?: number;
  indexedAt?: string;
  viewer?: { like?: string; repost?: string };
};

export type BlueskyFeedItem = {
  post: BlueskyPostView;
  reason?: { $type?: string };
  reply?: unknown;
};

function firstImage(embed: BlueskyPostView["embed"]): { url: string; alt: string | null } | null {
  if (!embed) return null;
  const images = embed.images ?? embed.media?.images;
  const image = images?.[0];
  if (image?.fullsize || image?.thumb) {
    return { url: image.fullsize ?? image.thumb ?? "", alt: image.alt?.trim() || null };
  }
  const thumb = embed.thumbnail ?? embed.media?.thumbnail ?? embed.external?.thumb;
  return thumb ? { url: thumb, alt: embed.external?.title ?? null } : null;
}

export function blueskyPermalink(handle: string, uri: string): string | null {
  const parts = parseAtUri(uri);
  if (!parts) return null;
  return `https://bsky.app/profile/${handle}/post/${parts.rkey}`;
}

export function blueskyPostToFeedPost(
  post: BlueskyPostView,
  context: {
    accountKind: "personal" | "business";
    ownDid: string;
    followersCount?: number | null;
  },
): SocialFeedPost {
  const image = firstImage(post.embed);
  const author = post.author;
  return {
    id: blueskyId(post.uri),
    authorName: author.displayName?.trim() || author.handle,
    authorHandle: author.handle,
    authorAvatarUrl: author.avatar ?? null,
    authorFollowersCount:
      author.did === context.ownDid ? (context.followersCount ?? null) : (author.followersCount ?? null),
    authorVerified: author.verification?.verifiedStatus === "valid",
    platform: "bluesky",
    accountKind: context.accountKind,
    body: post.record.text ?? "",
    imageUrl: image?.url ?? null,
    imageAlt: image?.alt ?? null,
    createdAt: post.record.createdAt ?? post.indexedAt ?? new Date(0).toISOString(),
    replyCount: post.replyCount ?? 0,
    repostCount: (post.repostCount ?? 0) + (post.quoteCount ?? 0),
    likeCount: post.likeCount ?? 0,
    saveCount: 0,
    permalink: blueskyPermalink(author.handle, post.uri),
    feed: "both",
    viewerLiked: Boolean(post.viewer?.like),
    viewerReposted: Boolean(post.viewer?.repost),
    own: author.did === context.ownDid,
  };
}

export function blueskyPostToComment(post: BlueskyPostView, rootId: string): SocialFeedComment {
  return {
    id: blueskyId(post.uri),
    postId: rootId,
    authorName: post.author.displayName?.trim() || post.author.handle,
    authorHandle: post.author.handle,
    authorAvatarUrl: post.author.avatar ?? null,
    authorVerified: post.author.verification?.verifiedStatus === "valid",
    body: post.record.text ?? "",
    createdAt: post.record.createdAt ?? post.indexedAt ?? new Date(0).toISOString(),
    likeCount: post.likeCount ?? 0,
  };
}

export type BlueskyThreadNode = {
  $type?: string;
  post?: BlueskyPostView;
  replies?: BlueskyThreadNode[];
};

/** Replies under a thread, flattened oldest first (nested replies included). */
export function flattenBlueskyReplies(node: BlueskyThreadNode, rootId: string): SocialFeedComment[] {
  const out: SocialFeedComment[] = [];
  const walk = (current: BlueskyThreadNode) => {
    for (const reply of current.replies ?? []) {
      if (!reply.post) continue;
      out.push(blueskyPostToComment(reply.post, rootId));
      walk(reply);
    }
  };
  walk(node);
  return out.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export type BlueskyNotificationView = {
  uri: string;
  cid: string;
  author: BlueskyAuthor;
  reason: string;
  reasonSubject?: string;
  record?: { text?: string; reply?: { root?: { uri: string } } };
  isRead: boolean;
  indexedAt: string;
};

const REASONS = new Set(["like", "repost", "follow", "mention", "reply", "quote"]);

export function blueskyNotification(view: BlueskyNotificationView): SocialNotification {
  const reason = REASONS.has(view.reason) ? (view.reason as SocialNotification["reason"]) : "other";
  const textual = reason === "reply" || reason === "mention" || reason === "quote";
  // Likes / reposts point at our post; replies open the thread they belong to.
  const subject =
    reason === "like" || reason === "repost"
      ? view.reasonSubject
      : reason === "reply"
        ? (view.record?.reply?.root?.uri ?? view.uri)
        : textual
          ? view.uri
          : undefined;
  return {
    id: blueskyId(view.uri),
    reason,
    authorName: view.author.displayName?.trim() || view.author.handle,
    authorHandle: view.author.handle,
    authorAvatarUrl: view.author.avatar ?? null,
    body: textual ? (view.record?.text ?? null) : null,
    postId: subject ? blueskyId(subject) : null,
    createdAt: view.indexedAt,
    read: view.isRead,
  };
}

export function blueskySuggestedProfile(author: BlueskyAuthor): SocialSuggestedProfile {
  return {
    id: author.did,
    name: author.displayName?.trim() || author.handle,
    handle: author.handle,
    bio: author.description?.trim() || null,
    avatarUrl: author.avatar ?? null,
    following: Boolean(author.viewer?.following),
  };
}
