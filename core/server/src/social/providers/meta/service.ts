import type {
  CreateSocialFeedCommentResult,
  PublishSocialPostResult,
  SocialAnalyticsSnapshot,
  SocialFeedCommentsList,
  SocialFeedList,
  SocialFeedPostReactionsList,
} from "@backsteros/contracts";

import { buildBasicAnalytics } from "../basic-analytics.js";
import { MetaApiError, metaGraph } from "./client.js";
import {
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

async function waitForInstagramContainer(target: MetaTarget, containerId: string) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const status = await metaGraph.get<{ status_code?: string; status?: string }>(
      containerId,
      { fields: "status_code,status" },
      target.auth,
    );
    if (status.status_code === "FINISHED" || status.status_code === "PUBLISHED") return;
    if (status.status_code === "ERROR" || status.status_code === "EXPIRED") {
      throw new MetaApiError(400, `Instagram couldn't use that image: ${status.status ?? status.status_code}`, "instagram_media");
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new MetaApiError(504, "Instagram is still processing the image. Try again in a minute.", "instagram_media_pending");
}

export async function publishMetaPost(
  workspaceId: string,
  input: Input & { body: string; firstComment?: string | null; imageUrl?: string | null },
): Promise<PublishSocialPostResult> {
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  const body = input.body.trim();
  let objectId: string;
  if (input.platform === "facebook") {
    if (input.imageUrl) {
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
    if (!input.imageUrl) {
      refuse("instagram", "Instagram posts need an image. Add an image link (a public https URL).");
    }
    if ([...body].length > INSTAGRAM_CAPTION_MAX) {
      refuse("instagram", `Instagram captions are at most ${INSTAGRAM_CAPTION_MAX} characters`);
    }
    const container = await metaGraph.post<{ id: string }>(
      `${target.objectId}/media`,
      { image_url: input.imageUrl, caption: body || undefined },
      target.auth,
    );
    await waitForInstagramContainer(target, container.id);
    objectId = (
      await metaGraph.post<{ id: string }>(`${target.objectId}/media_publish`, { creation_id: container.id }, target.auth)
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

export async function getMetaAnalytics(
  workspaceId: string,
  query: Input & { period: "7d" | "30d" },
  now = new Date(),
): Promise<SocialAnalyticsSnapshot> {
  const target = await metaTargetFor(workspaceId, query.platform, query.accountKind);
  const posts = await loadPosts(target, 100);
  return buildBasicAnalytics({
    platform: query.platform,
    platformLabel: LABEL[query.platform],
    accountKind: query.accountKind,
    period: query.period,
    followers: target.account.followersCount ?? 0,
    now,
    posts: posts.map(post => ({
      postId: post.id,
      title: post.body,
      createdAt: post.createdAt,
      interactions: post.likeCount + post.replyCount + post.repostCount,
    })),
  });
}
