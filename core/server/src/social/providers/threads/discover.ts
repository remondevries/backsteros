/**
 * Threads Explore: keyword and tag search, profile lookup with that account's
 * posts, and posts that mention you when the search is empty. Without Meta's
 * approval, keyword search may only return your own posts.
 */
import type { SocialDiscoverPostsList, SocialDiscoverSummary, SocialFeedPost } from "@backsteros/contracts";

import { ThreadsApiError, threadsGraph } from "./client.js";
import { threadsPostId } from "./service.js";
import { threadsTargetFor, type AccountKind, type ThreadsTarget } from "./store.js";

const SEARCH_FIELDS = "id,text,media_type,media_url,thumbnail_url,permalink,timestamp,username";
const PROFILE_FIELDS = "username,name,profile_picture_url,biography,follower_count";
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;
const TAG = /^[\p{L}\p{N}_]{1,100}$/u;

type Node = {
  id: string;
  text?: string;
  media_type?: string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  timestamp?: string;
  username?: string;
};
type Profile = { username?: string; name?: string; profile_picture_url?: string; biography?: string; follower_count?: number };

export function threadsSearchPost(
  node: Node,
  context: { accountKind: AccountKind; ownHandle: string; author?: { name: string; avatarUrl: string | null; followersCount: number | null } },
): SocialFeedPost {
  const handle = node.username ?? "threads";
  return {
    id: threadsPostId(node.id),
    authorName: context.author?.name ?? handle,
    authorHandle: handle,
    authorAvatarUrl: context.author?.avatarUrl ?? null,
    authorFollowersCount: context.author?.followersCount ?? null,
    platform: "threads",
    accountKind: context.accountKind,
    body: node.text ?? "",
    imageUrl: node.media_type === "VIDEO" ? (node.thumbnail_url ?? null) : (node.media_url ?? null),
    createdAt: node.timestamp ?? new Date(0).toISOString(),
    replyCount: 0,
    repostCount: 0,
    likeCount: 0,
    saveCount: 0,
    permalink: node.permalink ?? null,
    feed: "both",
    own: handle.toLowerCase() === context.ownHandle.toLowerCase(),
  };
}

/** Meta's permission errors, in words that say what to do. */
function permissionError(what: string, permission: string) {
  return (error: unknown): never => {
    if (error instanceof ThreadsApiError && (error.status === 403 || /permission|scope|\(#10\)|\(#200\)/i.test(error.message))) {
      // Meta says "app review may be required" when the permission is there but not approved yet.
      const needsReview = /review|beoordeling|access level|toegangsniveau/i.test(error.message);
      throw new ThreadsApiError(
        403,
        needsReview
          ? `Threads only allows ${what} after Meta approves ${permission} in App Review.`
          : `Threads didn't allow ${what}. Add ${permission} to your Meta app's Threads use case, then reconnect Threads in Settings.`,
        needsReview ? "threads_review_required" : "threads_permission",
      );
    }
    throw error;
  };
}

async function search(target: ThreadsTarget, accountKind: AccountKind, q: string, mode: "KEYWORD" | "TAG"): Promise<SocialDiscoverPostsList> {
  const body = await threadsGraph
    .get<{ data?: Node[] }>(
      "keyword_search",
      { q, search_type: "TOP", search_mode: mode, fields: SEARCH_FIELDS, limit: 25 },
      target.token,
    )
    .catch(permissionError("search", "threads_keyword_search"));
  return {
    source: "live",
    platform: "threads",
    posts: (body.data ?? []).map(node => threadsSearchPost(node, { accountKind, ownHandle: target.account.handle })),
    cursor: null,
  };
}

async function account(target: ThreadsTarget, accountKind: AccountKind, username: string): Promise<SocialDiscoverPostsList> {
  const lookup = permissionError("profile lookup", "threads_profile_discovery");
  const profile = await threadsGraph
    .get<Profile>("profile_lookup", { username, fields: PROFILE_FIELDS }, target.token)
    .catch((error: unknown) => {
      if (error instanceof ThreadsApiError && error.status === 404) {
        throw new ThreadsApiError(404, `No public Threads account @${username}`, "not_found");
      }
      return lookup(error);
    });
  const posts = await threadsGraph
    .get<{ data?: Node[] }>("profile_posts", { username, fields: SEARCH_FIELDS, limit: 25 }, target.token)
    .catch(lookup);
  const author = {
    name: profile.name?.trim() || username,
    avatarUrl: profile.profile_picture_url ?? null,
    followersCount: profile.follower_count ?? null,
  };
  return {
    source: "live",
    platform: "threads",
    posts: (posts.data ?? []).map(node => threadsSearchPost({ ...node, username: node.username ?? username }, { accountKind, ownHandle: target.account.handle, author })),
    cursor: null,
    profile: {
      // Threads has no follow API.
      id: null,
      name: author.name,
      handle: profile.username ?? username,
      avatarUrl: author.avatarUrl,
      bio: profile.biography ?? null,
      followersCount: author.followersCount,
      postsCount: null,
    },
  };
}

async function mentions(target: ThreadsTarget, accountKind: AccountKind): Promise<SocialDiscoverPostsList> {
  const body = await threadsGraph
    .get<{ data?: Node[] }>(`${target.userId}/mentions`, { fields: SEARCH_FIELDS, limit: 25 }, target.token)
    .catch(permissionError("reading mentions", "threads_manage_mentions"));
  return {
    source: "live",
    platform: "threads",
    posts: (body.data ?? []).map(node => threadsSearchPost(node, { accountKind, ownHandle: target.account.handle })),
    cursor: null,
  };
}

export async function listThreadsDiscoverPosts(
  workspaceId: string,
  query: { accountKind: AccountKind; q?: string; cursor?: string },
): Promise<SocialDiscoverPostsList> {
  const target = await threadsTargetFor(workspaceId, query.accountKind);
  const text = query.q?.trim() ?? "";
  if (!text) return mentions(target, query.accountKind);
  if (text.startsWith("@")) {
    const username = text.slice(1).toLowerCase();
    if (!USERNAME.test(username)) throw new ThreadsApiError(400, "That isn't a Threads username", "bad_request");
    return account(target, query.accountKind, username);
  }
  if (text.startsWith("#")) {
    const tag = text.slice(1);
    if (!TAG.test(tag)) throw new ThreadsApiError(400, "That isn't a Threads tag", "bad_request");
    return search(target, query.accountKind, tag, "TAG");
  }
  return search(target, query.accountKind, text.slice(0, 200), "KEYWORD");
}

export function threadsDiscoverSummary(): SocialDiscoverSummary {
  return { source: "live", platform: "threads", trending: [], suggestions: [] };
}
