/**
 * Social layer settings + provider webhook ingest (OS-98).
 * Template: Mapbox settings + AgentMail webhook ingest.
 */
import type { Context, Hono } from "hono";

import {
  createSocialPlannedPostSchema,
  editSocialFeedPostInputSchema,
  likeSocialFeedCommentInputSchema,
  likeSocialFeedPostInputSchema,
  publishSocialPostInputSchema,
  resolveSocialLinkedInMentionQuerySchema,
  socialConnectAccountInputSchema,
  createSocialFeedCommentInputSchema,
  deleteSocialFeedCommentInputSchema,
  deleteSocialFeedPostInputSchema,
  socialAnalyticsQuerySchema,
  socialFeedCommentsQuerySchema,
  socialFeedPostReactionsQuerySchema,
  socialFeedQuerySchema,
  unlikeSocialFeedCommentInputSchema,
  unlikeSocialFeedPostInputSchema,
  updateSocialPlannedPostSchema,
  updateSocialSettingsSchema,
  connectBlueskyAccountInputSchema,
  metaAssignInputSchema,
  metaAuthorizeInputSchema,
  metaCallbackInputSchema,
  updateMetaSettingsInputSchema,
  linkedInAssignInputSchema,
  linkedInAuthorizeInputSchema,
  linkedInCallbackInputSchema,
  updateLinkedInSettingsInputSchema,
  threadsAuthorizeInputSchema,
  threadsCallbackInputSchema,
  threadsDisconnectInputSchema,
  updateThreadsSettingsInputSchema,
  devnullAuthorizeInputSchema,
  devnullCallbackInputSchema,
  devnullDisconnectInputSchema,
  mastodonAuthorizeInputSchema,
  mastodonCallbackInputSchema,
  mastodonDisconnectInputSchema,
  socialDiscoverPostsQuerySchema,
  socialFollowInputSchema,
  socialExplorePlatformSchema,
  socialRepostInputSchema,
  socialDmPlatformSchema,
  type SocialDmPlatform,
  socialSendDirectMessageInputSchema,
  socialNotificationReplyInputSchema,
  socialSaveInputSchema,
  socialUnsaveInputSchema,
  socialPlannedPostAccountKindSchema,
} from "@backsteros/contracts";

import {
  BlueskyApiError,
  connectBlueskyAccount,
  createBlueskyComment,
  deleteBlueskyComment,
  deleteBlueskyPost,
  disconnectBlueskyAccount,
  followBlueskyProfile,
  repostBlueskyPost,
  unrepostBlueskyPost,
  getBlueskyAnalytics,
  getBlueskyDiscoverSummary,
  likeBlueskyPost,
  listBlueskyComments,
  listBlueskyDiscoverPosts,
  listBlueskyFeedPosts,
  listBlueskyNotifications,
  listBlueskyReactions,
  publishBlueskyPost,
  unfollowBlueskyProfile,
  unlikeBlueskyPost,
  blueskyMessages,
} from "../social/providers/bluesky/index.js";
import {
  MetaApiError,
  assignMetaPage,
  authorizeMeta,
  completeMetaCallback,
  disconnectMetaAccount,
  getMetaSettings,
  metaService,
  metaWebhook,
  signOutMeta,
  updateMetaSettings,
} from "../social/providers/meta/index.js";
import {
  LinkedInApiError,
  assignLinkedIn,
  authorizeLinkedIn,
  completeLinkedInCallback,
  deleteLinkedInPost,
  disconnectLinkedInAccount,
  getLinkedInSettings,
  linkedInTargetFor,
  publishLinkedInPost,
  signOutLinkedIn,
  updateLinkedInSettings,
} from "../social/providers/linkedin/index.js";
import {
  ThreadsApiError,
  authorizeThreads,
  completeThreadsCallback,
  createThreadsReply,
  deleteThreadsObject,
  disconnectThreadsAccount,
  disconnectThreadsKind,
  getThreadsAnalytics,
  getThreadsSettings,
  listThreadsComments,
  listThreadsFeedPosts,
  listThreadsNotifications,
  publishThreadsPost,
  updateThreadsSettings,
  listThreadsDiscoverPosts,
  threadsDiscoverSummary,
} from "../social/providers/threads/index.js";
import { MAX_POST_VIDEO_BYTES, PostVideoError } from "../social/providers/publish-video.js";
import {
  MastodonApiError,
  authorizeMastodon,
  boostMastodonStatus,
  followMastodonProfile,
  getMastodonDiscoverSummary,
  listMastodonDiscoverPosts,
  unboostMastodonStatus,
  unfollowMastodonProfile,
  completeMastodonCallback,
  createMastodonReply,
  deleteMastodonStatus,
  disconnectMastodonAccount,
  disconnectMastodonKind,
  editMastodonPost,
  getMastodonAnalytics,
  getMastodonSettings,
  likeMastodonStatus,
  listMastodonComments,
  listMastodonFeedPosts,
  listMastodonNotifications,
  publishMastodonPost,
  unlikeMastodonStatus,
  mastodonMessages,
} from "../social/providers/mastodon/index.js";
import {
  DevnullApiError,
  authorizeDevnull,
  followDevnullProfile,
  getDevnullDiscoverSummary,
  listDevnullDiscoverPosts,
  unfollowDevnullProfile,
  completeDevnullCallback,
  createDevnullReply,
  deleteDevnullCommit,
  disconnectDevnullAccount,
  disconnectDevnullKind,
  getDevnullAnalytics,
  getDevnullSettings,
  listDevnullComments,
  listDevnullFeedPosts,
  listDevnullNotifications,
  publishDevnullPost,
  starDevnullCommit,
  unstarDevnullCommit,
  devnullMessages,
} from "../social/providers/devnull/index.js";
import { discoverPosts } from "../social/discover.js";
import { listSavedItems, markSavedSeen, refreshSavedCounts, saveItem, unsaveItem } from "../social/saved.js";
import { bodyLimit } from "hono/body-limit";

import {
  createSocialPlannedPost,
  deleteSocialPlannedPost,
  getSocialPlannedPostMediaBytes,
  listSocialPlannedPosts,
  updateSocialPlannedPost,
  attachSocialPlannedPostVideo,
} from "../social/planned-posts.js";
import {
  createSocialFeedComment,
  deleteSocialFeedComment,
  deleteSocialFeedPost,
  disconnectSocialAccount,
  editSocialFeedPost,
  getSocialAnalytics,
  getSocialSettings,
  handleZernioWebhookDelivery,
  likeSocialFeedComment,
  likeSocialFeedPost,
  listSocialFeedComments,
  listSocialFeedPostReactions,
  listSocialFeedPosts,
  listZernioWebhookSecrets,
  publishSocialPost,
  resolveSocialLinkedInMention,
  startSocialAccountConnect,
  syncSocialAccounts,
  testSocialConnection,
  unlikeSocialFeedComment,
  unlikeSocialFeedPost,
  updateSocialSettings,
  zernioHeadersFromRequest,
  ZernioApiError,
} from "../social/providers/zernio/index.js";
import { can, forbidden, getAuth, notFound } from "./route-helpers.js";
import { decodePostImages } from "../social/providers/publish-images.js";

export function registerSocialRoutes(app: Hono) {
  app.get("/api/v1/settings/social", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(await getSocialSettings(auth.workspaceId));
  });

  app.patch("/api/v1/settings/social", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateSocialSettingsSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid social settings", code: "bad_request" },
        400,
      );
    }
    return c.json(await updateSocialSettings(auth.workspaceId, parsed.data));
  });

  app.get("/api/v1/settings/social/test", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(await testSocialConnection(auth.workspaceId));
  });

  app.post("/api/v1/settings/social/sync-accounts", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      return c.json(await syncSocialAccounts(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/connect", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = socialConnectAccountInputSchema.safeParse(
      await c.req.json(),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid connect request", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        await startSocialAccountConnect(auth.workspaceId, parsed.data.platform, {
          redirectUrl: parsed.data.redirectUrl,
          reconnectAccountId: parsed.data.reconnectAccountId,
        }),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post(
    "/api/v1/settings/social/accounts/:accountId/disconnect",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
      const accountId = decodeURIComponent(c.req.param("accountId"));
      try {
        if (
          (await disconnectBlueskyAccount(auth.workspaceId, accountId)) ||
          (await disconnectMetaAccount(auth.workspaceId, accountId)) ||
          (await disconnectLinkedInAccount(auth.workspaceId, accountId)) ||
          (await disconnectThreadsAccount(auth.workspaceId, accountId)) ||
          (await disconnectMastodonAccount(auth.workspaceId, accountId)) ||
          (await disconnectDevnullAccount(auth.workspaceId, accountId))
        ) {
          return c.json(await getSocialSettings(auth.workspaceId));
        }
        return c.json(await disconnectSocialAccount(auth.workspaceId, accountId));
      } catch (error) {
        return socialError(c, error);
      }
    },
  );

  app.get("/api/v1/social/feed", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const parsed = socialFeedQuerySchema.safeParse({
      platform: c.req.query("platform"),
      accountKind: c.req.query("accountKind"),
    });
    if (!parsed.success) {
      return c.json(
        { error: "Invalid social feed query", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json((parsed.data.platform === "bluesky"
          ? await listBlueskyFeedPosts(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? await listDevnullFeedPosts(auth.workspaceId, parsed.data)
          : parsed.data.platform === "mastodon"
            ? await listMastodonFeedPosts(auth.workspaceId, parsed.data)
          : parsed.data.platform === "threads"
            ? await listThreadsFeedPosts(auth.workspaceId, parsed.data)
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.listMetaFeedPosts(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await listSocialFeedPosts(auth.workspaceId, parsed.data)));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/analytics", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const parsed = socialAnalyticsQuerySchema.safeParse({
      accountKind: c.req.query("accountKind"),
      period: c.req.query("period") ?? undefined,
      platform: c.req.query("platform") ?? undefined,
    });
    if (!parsed.success) {
      return c.json(
        { error: "Invalid social analytics query", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json((parsed.data.platform === "bluesky"
          ? await getBlueskyAnalytics(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? await getDevnullAnalytics(auth.workspaceId, parsed.data)
          : parsed.data.platform === "mastodon"
            ? await getMastodonAnalytics(auth.workspaceId, parsed.data)
          : parsed.data.platform === "threads"
            ? await getThreadsAnalytics(auth.workspaceId, parsed.data)
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.getMetaAnalytics(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await getSocialAnalytics(auth.workspaceId, parsed.data)));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/feed/comments", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const parsed = socialFeedCommentsQuerySchema.safeParse({
      platform: c.req.query("platform"),
      accountKind: c.req.query("accountKind"),
      postId: c.req.query("postId"),
    });
    if (!parsed.success) {
      return c.json(
        { error: "Invalid social feed comments query", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        (parsed.data.platform === "bluesky"
          ? await listBlueskyComments(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? await listDevnullComments(auth.workspaceId, parsed.data)
          : parsed.data.platform === "mastodon"
            ? await listMastodonComments(auth.workspaceId, parsed.data)
          : parsed.data.platform === "threads"
            ? await listThreadsComments(auth.workspaceId, parsed.data)
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.listMetaComments(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await listSocialFeedComments(auth.workspaceId, parsed.data)),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/publish", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = publishSocialPostInputSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid publish request", code: "bad_request" },
        400,
      );
    }
    try {
      const images = decodePostImages(parsed.data.images);
      // Direct LinkedIn when the bundle has it; polls and reshares are Zernio's.
      if (
        parsed.data.platform === "linkedin" &&
        !parsed.data.poll &&
        !parsed.data.reshareUrl &&
        (await linkedInTargetFor(auth.workspaceId, parsed.data.accountKind))
      ) {
        return c.json(await publishLinkedInPost(auth.workspaceId, { ...parsed.data, images }));
      }
      if (images.length && parsed.data.platform === "linkedin") {
        return c.json(
          { error: "Images for LinkedIn need the direct LinkedIn connection (Settings → LinkedIn)", code: "bad_request" },
          400,
        );
      }
      return c.json((parsed.data.platform === "bluesky"
          ? await publishBlueskyPost(auth.workspaceId, { ...parsed.data, images })
          : parsed.data.platform === "dev-null"
            ? await publishDevnullPost(auth.workspaceId, { ...parsed.data, images })
          : parsed.data.platform === "mastodon"
            ? await publishMastodonPost(auth.workspaceId, { ...parsed.data, images })
          : parsed.data.platform === "threads"
            ? await publishThreadsPost(auth.workspaceId, { ...parsed.data, images })
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.publishMetaPost(auth.workspaceId, {
                ...parsed.data,
                platform: parsed.data.platform,
                images,
              })
          : await publishSocialPost(auth.workspaceId, parsed.data)));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/feed/like", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = likeSocialFeedPostInputSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid like request", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json((parsed.data.platform === "bluesky"
          ? await likeBlueskyPost(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? await starDevnullCommit(auth.workspaceId, parsed.data)
          : parsed.data.platform === "mastodon"
            ? await likeMastodonStatus(auth.workspaceId, parsed.data)
          : parsed.data.platform === "threads"
            ? threadsUnsupported("Threads doesn't allow likes through its API.")
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.likeMetaObject(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await likeSocialFeedPost(auth.workspaceId, parsed.data)));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/feed/unlike", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = unlikeSocialFeedPostInputSchema.safeParse(
      await c.req.json(),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid unlike request", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json((parsed.data.platform === "bluesky"
          ? await unlikeBlueskyPost(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? await unstarDevnullCommit(auth.workspaceId, parsed.data)
          : parsed.data.platform === "mastodon"
            ? await unlikeMastodonStatus(auth.workspaceId, parsed.data)
          : parsed.data.platform === "threads"
            ? threadsUnsupported("Threads doesn't allow likes through its API.")
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.unlikeMetaObject(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await unlikeSocialFeedPost(auth.workspaceId, parsed.data)));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/feed/comments", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = createSocialFeedCommentInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid social comment", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        (parsed.data.platform === "bluesky"
          ? await createBlueskyComment(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? await createDevnullReply(auth.workspaceId, parsed.data)
          : parsed.data.platform === "mastodon"
            ? await createMastodonReply(auth.workspaceId, parsed.data)
          : parsed.data.platform === "threads"
            ? await createThreadsReply(auth.workspaceId, parsed.data)
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.createMetaComment(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await createSocialFeedComment(auth.workspaceId, parsed.data)),
        201,
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/feed/comments/delete", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = deleteSocialFeedCommentInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid social comment delete", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        (parsed.data.platform === "bluesky"
          ? await deleteBlueskyComment(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? await deleteDevnullCommit(auth.workspaceId, { accountKind: parsed.data.accountKind, id: parsed.data.commentId })
          : parsed.data.platform === "mastodon"
            ? await deleteMastodonStatus(auth.workspaceId, { accountKind: parsed.data.accountKind, id: parsed.data.commentId })
          : parsed.data.platform === "threads"
            ? await deleteThreadsObject(auth.workspaceId, { accountKind: parsed.data.accountKind, id: parsed.data.commentId })
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.deleteMetaComment(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await deleteSocialFeedComment(auth.workspaceId, parsed.data)),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/feed/delete", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = deleteSocialFeedPostInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid social post delete", code: "bad_request" },
        400,
      );
    }
    try {
      // Posts made through direct LinkedIn carry a `linkedin:` id.
      if (parsed.data.platform === "linkedin" && parsed.data.postId.startsWith("linkedin:")) {
        return c.json(await deleteLinkedInPost(auth.workspaceId, parsed.data));
      }
      return c.json((parsed.data.platform === "bluesky"
          ? await deleteBlueskyPost(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? await deleteDevnullCommit(auth.workspaceId, { accountKind: parsed.data.accountKind, id: parsed.data.postId })
          : parsed.data.platform === "mastodon"
            ? await deleteMastodonStatus(auth.workspaceId, { accountKind: parsed.data.accountKind, id: parsed.data.postId })
          : parsed.data.platform === "threads"
            ? await deleteThreadsObject(auth.workspaceId, { accountKind: parsed.data.accountKind, id: parsed.data.postId })
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.deleteMetaPost(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await deleteSocialFeedPost(auth.workspaceId, parsed.data)));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/feed/edit", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = editSocialFeedPostInputSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid edit request", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json((parsed.data.platform === "bluesky"
          ? rejectBlueskyEdit()
          : parsed.data.platform === "dev-null"
            ? threadsUnsupported("dev-null commits can't be edited. Delete it and commit again.")
          : parsed.data.platform === "mastodon"
            ? await editMastodonPost(auth.workspaceId, parsed.data)
          : parsed.data.platform === "threads"
            ? threadsUnsupported("Threads posts can't be edited. Delete it and post again.")
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.editMetaPost(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await editSocialFeedPost(auth.workspaceId, parsed.data)));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/feed/comments/like", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = likeSocialFeedCommentInputSchema.safeParse(
      await c.req.json(),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid comment like request", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json((parsed.data.platform === "bluesky"
          ? await likeBlueskyPost(auth.workspaceId, {
              accountKind: parsed.data.accountKind,
              postId: parsed.data.commentId,
            })
          : parsed.data.platform === "dev-null"
            ? await starDevnullCommit(auth.workspaceId, { accountKind: parsed.data.accountKind, postId: parsed.data.commentId })
          : parsed.data.platform === "mastodon"
            ? await likeMastodonStatus(auth.workspaceId, { accountKind: parsed.data.accountKind, postId: parsed.data.commentId })
          : parsed.data.platform === "threads"
            ? threadsUnsupported("Threads doesn't allow likes through its API.")
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.likeMetaObject(
                auth.workspaceId,
                {
                  platform: parsed.data.platform,
                  accountKind: parsed.data.accountKind,
                  postId: parsed.data.commentId,
                },
                "comment",
              )
          : await likeSocialFeedComment(auth.workspaceId, parsed.data)));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/feed/comments/unlike", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = unlikeSocialFeedCommentInputSchema.safeParse(
      await c.req.json(),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid comment unlike request", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        (parsed.data.platform === "bluesky"
          ? await unlikeBlueskyPost(auth.workspaceId, {
              accountKind: parsed.data.accountKind,
              postId: parsed.data.commentId,
            })
          : parsed.data.platform === "dev-null"
            ? await unstarDevnullCommit(auth.workspaceId, { accountKind: parsed.data.accountKind, postId: parsed.data.commentId })
          : parsed.data.platform === "mastodon"
            ? await unlikeMastodonStatus(auth.workspaceId, { accountKind: parsed.data.accountKind, postId: parsed.data.commentId })
          : parsed.data.platform === "threads"
            ? threadsUnsupported("Threads doesn't allow likes through its API.")
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.unlikeMetaObject(
                auth.workspaceId,
                {
                  platform: parsed.data.platform,
                  accountKind: parsed.data.accountKind,
                  postId: parsed.data.commentId,
                },
                "comment",
              )
          : await unlikeSocialFeedComment(auth.workspaceId, parsed.data)),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/feed/reactions", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const parsed = socialFeedPostReactionsQuerySchema.safeParse({
      platform: c.req.query("platform"),
      accountKind: c.req.query("accountKind"),
      postId: c.req.query("postId"),
      limit: c.req.query("limit") ?? undefined,
    });
    if (!parsed.success) {
      return c.json(
        { error: "Invalid social feed reactions query", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        (parsed.data.platform === "bluesky"
          ? await listBlueskyReactions(auth.workspaceId, parsed.data)
          : parsed.data.platform === "dev-null"
            ? { source: "live" as const, platform: "dev-null" as const, accountKind: parsed.data.accountKind, postId: parsed.data.postId, reactions: [] }
          : parsed.data.platform === "mastodon"
            ? { source: "live" as const, platform: "mastodon" as const, accountKind: parsed.data.accountKind, postId: parsed.data.postId, reactions: [] }
          : parsed.data.platform === "threads"
            ? { source: "live" as const, platform: "threads" as const, accountKind: parsed.data.accountKind, postId: parsed.data.postId, reactions: [] }
          : isMetaPlatform(parsed.data.platform)
            ? await metaService.listMetaReactions(auth.workspaceId, { ...parsed.data, platform: parsed.data.platform })
          : await listSocialFeedPostReactions(auth.workspaceId, parsed.data)),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/linkedin/mentions", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const parsed = resolveSocialLinkedInMentionQuerySchema.safeParse({
      platform: c.req.query("platform"),
      accountKind: c.req.query("accountKind"),
      url: c.req.query("url"),
    });
    if (!parsed.success) {
      return c.json(
        { error: "Invalid LinkedIn mention query", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        await resolveSocialLinkedInMention(auth.workspaceId, parsed.data),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/planned-posts", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const posts = await listSocialPlannedPosts(auth.workspaceId);
    return c.json({ posts });
  });

  app.post("/api/v1/social/planned-posts", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = createSocialPlannedPostSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid planned post", code: "bad_request" },
        400,
      );
    }
    try {
      const created = await createSocialPlannedPost(
        auth.workspaceId,
        parsed.data,
      );
      return c.json(created, 201);
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.patch("/api/v1/social/planned-posts/:id", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const id = decodeURIComponent(c.req.param("id"));
    const parsed = updateSocialPlannedPostSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid planned post patch", code: "bad_request" },
        400,
      );
    }
    try {
      const updated = await updateSocialPlannedPost(
        auth.workspaceId,
        id,
        parsed.data,
      );
      if (!updated) return c.json(notFound("Planned post"), 404);
      return c.json(updated);
    } catch (error) {
      return socialError(c, error);
    }
  });

  // Raw video bytes (Content-Type video/mp4 or video/quicktime); ?filename=.
  app.post(
    "/api/v1/social/planned-posts/:id/video",
    bodyLimit({
      maxSize: MAX_POST_VIDEO_BYTES,
      onError: (c) => c.json({ error: "Videos must be 100 MB or smaller", code: "too_large" }, 413),
    }),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "social:write")) return c.json(forbidden(), 403);
      const id = decodeURIComponent(c.req.param("id"));
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      if (!bytes.byteLength) return c.json({ error: "No video was sent", code: "bad_request" }, 400);
      try {
        const updated = await attachSocialPlannedPostVideo(auth.workspaceId, id, {
          bytes,
          filename: c.req.query("filename")?.slice(0, 200) ?? null,
        });
        if (!updated) return c.json(notFound("Planned post"), 404);
        return c.json(updated);
      } catch (error) {
        return socialError(c, error);
      }
    },
  );

  app.delete("/api/v1/social/planned-posts/:id", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const id = decodeURIComponent(c.req.param("id"));
    const deleted = await deleteSocialPlannedPost(auth.workspaceId, id);
    if (!deleted) return c.json(notFound("Planned post"), 404);
    return c.body(null, 204);
  });

  app.get("/api/v1/social/planned-posts/:id/media/:mediaId", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const id = decodeURIComponent(c.req.param("id"));
    const mediaId = decodeURIComponent(c.req.param("mediaId"));
    const media = await getSocialPlannedPostMediaBytes(
      auth.workspaceId,
      id,
      mediaId,
    );
    if (!media) return c.json(notFound("Planned post media"), 404);
    c.header("Content-Type", media.contentType);
    if (media.filename) {
      c.header(
        "Content-Disposition",
        `inline; filename="${media.filename.replace(/"/g, "")}"`,
      );
    }
    c.header("Cache-Control", "private, max-age=3600");
    return c.body(Buffer.from(media.bytes));
  });

  /**
   * Provider webhook ingest. Signature-verified; auth middleware skips this path.
   * Ack fast (204); work runs in a background job.
   */
  app.get("/api/v1/settings/social/meta", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(await getMetaSettings(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.patch("/api/v1/settings/social/meta", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateMetaSettingsInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid Meta settings", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(await updateMetaSettings(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/meta/authorize", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = metaAuthorizeInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid redirect URI", code: "bad_request" }, 400);
    }
    try {
      return c.json(await authorizeMeta(auth.workspaceId, parsed.data.redirectUri));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/meta/callback", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = metaCallbackInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid Facebook sign-in response", code: "bad_request" }, 400);
    }
    try {
      return c.json(await completeMetaCallback(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/meta/assign", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = metaAssignInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid Page choice", code: "bad_request" }, 400);
    }
    try {
      return c.json(await assignMetaPage(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/meta/sign-out", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      return c.json(await signOutMeta(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/settings/social/linkedin", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(await getLinkedInSettings(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.patch("/api/v1/settings/social/linkedin", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateLinkedInSettingsInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid LinkedIn settings", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(await updateLinkedInSettings(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/linkedin/authorize", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = linkedInAuthorizeInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid redirect URL", code: "bad_request" }, 400);
    }
    try {
      return c.json(await authorizeLinkedIn(auth.workspaceId, parsed.data.redirectUri));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/linkedin/callback", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = linkedInCallbackInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid LinkedIn sign-in response", code: "bad_request" }, 400);
    }
    try {
      return c.json(await completeLinkedInCallback(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/linkedin/assign", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = linkedInAssignInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid LinkedIn account choice", code: "bad_request" }, 400);
    }
    try {
      return c.json(await assignLinkedIn(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/linkedin/sign-out", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      return c.json(await signOutLinkedIn(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/settings/social/devnull", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(await getDevnullSettings(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/devnull/authorize", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = devnullAuthorizeInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid dev-null sign-in request", code: "bad_request" }, 400);
    try {
      return c.json(await authorizeDevnull(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/devnull/callback", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = devnullCallbackInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Paste the whole link from your browser's address bar.", code: "bad_request" }, 400);
    try {
      return c.json(await completeDevnullCallback(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/devnull/disconnect", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = devnullDisconnectInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid dev-null account", code: "bad_request" }, 400);
    try {
      return c.json(await disconnectDevnullKind(auth.workspaceId, parsed.data.accountKind));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/settings/social/mastodon", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(await getMastodonSettings(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/mastodon/authorize", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = mastodonAuthorizeInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid Mastodon sign-in request", code: "bad_request" }, 400);
    }
    try {
      return c.json(await authorizeMastodon(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/mastodon/callback", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = mastodonCallbackInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid Mastodon sign-in response", code: "bad_request" }, 400);
    try {
      return c.json(await completeMastodonCallback(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/mastodon/disconnect", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = mastodonDisconnectInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid Mastodon account", code: "bad_request" }, 400);
    try {
      return c.json(await disconnectMastodonKind(auth.workspaceId, parsed.data.accountKind));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/settings/social/threads", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(await getThreadsSettings(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.patch("/api/v1/settings/social/threads", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateThreadsSettingsInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid Threads settings", code: "bad_request" }, 400);
    }
    try {
      return c.json(await updateThreadsSettings(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/threads/authorize", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = threadsAuthorizeInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid Threads sign-in request", code: "bad_request" }, 400);
    try {
      return c.json(await authorizeThreads(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/threads/callback", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = threadsCallbackInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid Threads sign-in response", code: "bad_request" }, 400);
    try {
      return c.json(await completeThreadsCallback(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/threads/disconnect", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = threadsDisconnectInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid Threads account", code: "bad_request" }, 400);
    try {
      return c.json(await disconnectThreadsKind(auth.workspaceId, parsed.data.accountKind));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/settings/social/bluesky", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = connectBlueskyAccountInputSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid Bluesky sign-in", code: "bad_request" },
        400,
      );
    }
    try {
      await connectBlueskyAccount(auth.workspaceId, parsed.data);
      return c.json(await getSocialSettings(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  const dmProvider = (platform: SocialDmPlatform) =>
    platform === "bluesky"
      ? {
          list: blueskyMessages.listBlueskyConversations,
          get: blueskyMessages.getBlueskyConversation,
          send: blueskyMessages.sendBlueskyDirectMessage,
        }
      : platform === "mastodon"
        ? {
            list: mastodonMessages.listMastodonConversations,
            get: mastodonMessages.getMastodonConversation,
            send: mastodonMessages.sendMastodonDirectMessage,
          }
        : {
            list: devnullMessages.listDevnullConversations,
            get: devnullMessages.getDevnullConversation,
            send: devnullMessages.sendDevnullDirectMessage,
          };

  app.get("/api/v1/social/saved", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    return c.json({ items: await listSavedItems(auth.workspaceId) });
  });

  app.post("/api/v1/social/saved", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = socialSaveInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid item to save", code: "bad_request" }, 400);
    return c.json(await saveItem(auth.workspaceId, parsed.data));
  });

  /** Re-check saved searches and accounts for new posts (each at most every 15 minutes). */
  app.post("/api/v1/social/saved/refresh", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    return c.json({ items: await refreshSavedCounts(auth.workspaceId) });
  });

  app.post("/api/v1/social/saved/seen", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = socialUnsaveInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid saved item", code: "bad_request" }, 400);
    const item = await markSavedSeen(auth.workspaceId, parsed.data.id);
    return item ? c.json(item) : c.json({ error: "Saved item not found", code: "not_found" }, 404);
  });

  app.post("/api/v1/social/saved/delete", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = socialUnsaveInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid saved item", code: "bad_request" }, 400);
    await unsaveItem(auth.workspaceId, parsed.data.id);
    return c.json({ ok: true });
  });

  app.get("/api/v1/social/conversations", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const platform = socialDmPlatformSchema.safeParse(c.req.query("platform"));
    const accountKind = socialPlannedPostAccountKindSchema.safeParse(c.req.query("accountKind"));
    if (!platform.success || !accountKind.success) return c.json({ error: "Invalid conversations query", code: "bad_request" }, 400);
    try {
      return c.json(await dmProvider(platform.data).list(auth.workspaceId, { accountKind: accountKind.data }));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/conversations/:id", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const platform = socialDmPlatformSchema.safeParse(c.req.query("platform"));
    const accountKind = socialPlannedPostAccountKindSchema.safeParse(c.req.query("accountKind"));
    if (!platform.success || !accountKind.success) return c.json({ error: "Invalid conversation query", code: "bad_request" }, 400);
    try {
      return c.json(
        await dmProvider(platform.data).get(auth.workspaceId, {
          accountKind: accountKind.data,
          conversationId: decodeURIComponent(c.req.param("id")),
        }),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/social/conversations/:id/messages", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = socialSendDirectMessageInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Write a message to send", code: "bad_request" }, 400);
    try {
      return c.json(
        await dmProvider(parsed.data.platform).send(auth.workspaceId, {
          accountKind: parsed.data.accountKind,
          conversationId: decodeURIComponent(c.req.param("id")),
          replyToId: parsed.data.replyToId,
          text: parsed.data.text,
        }),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/discover/posts", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const parsed = socialDiscoverPostsQuerySchema.safeParse({
      platform: c.req.query("platform"),
      accountKind: c.req.query("accountKind"),
      q: c.req.query("q") || undefined,
      cursor: c.req.query("cursor") || undefined,
    });
    if (!parsed.success) {
      return c.json(
        { error: "Invalid discover query", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(await discoverPosts(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/discover/summary", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const accountKind = socialPlannedPostAccountKindSchema.safeParse(
      c.req.query("accountKind"),
    );
    const platform = socialExplorePlatformSchema.safeParse(c.req.query("platform"));
    if (!platform.success || !accountKind.success) {
      return c.json(
        { error: "Invalid discover query", code: "bad_request" },
        400,
      );
    }
    try {
      const input = { accountKind: accountKind.data };
      return c.json(
        platform.data === "mastodon"
          ? await getMastodonDiscoverSummary(auth.workspaceId, input)
          : platform.data === "dev-null"
            ? await getDevnullDiscoverSummary(auth.workspaceId, input)
          : platform.data === "instagram"
            ? metaService.instagramDiscoverSummary()
          : platform.data === "threads"
            ? threadsDiscoverSummary()
            : await getBlueskyDiscoverSummary(auth.workspaceId, input),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.get("/api/v1/social/notifications", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const accountKind = socialPlannedPostAccountKindSchema.safeParse(
      c.req.query("accountKind"),
    );
    const platform = c.req.query("platform");
    if (
      (platform !== "bluesky" &&
        platform !== "facebook" &&
        platform !== "instagram" &&
        platform !== "threads" &&
        platform !== "mastodon" &&
        platform !== "dev-null") ||
      !accountKind.success
    ) {
      return c.json(
        { error: "Invalid notifications query", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        platform === "bluesky"
          ? await listBlueskyNotifications(auth.workspaceId, {
              accountKind: accountKind.data,
            })
          : platform === "dev-null"
            ? await listDevnullNotifications(auth.workspaceId, { accountKind: accountKind.data })
          : platform === "mastodon"
            ? await listMastodonNotifications(auth.workspaceId, { accountKind: accountKind.data })
          : platform === "threads"
            ? await listThreadsNotifications(auth.workspaceId, { accountKind: accountKind.data })
          : await metaService.listMetaNotifications(auth.workspaceId, {
              platform,
              accountKind: accountKind.data,
            }),
      );
    } catch (error) {
      return socialError(c, error);
    }
  });

  for (const action of ["follow", "unfollow"] as const) {
    app.post(`/api/v1/social/${action}`, async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "social:write")) return c.json(forbidden(), 403);
      const parsed = socialFollowInputSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json(
          { error: `Invalid ${action} request`, code: "bad_request" },
          400,
        );
      }
      try {
        const follow = action === "follow";
        if (parsed.data.platform === "instagram" || parsed.data.platform === "threads") {
          const label = parsed.data.platform === "instagram" ? "Instagram" : "Threads";
          return c.json({ error: `${label} doesn't let apps follow accounts. Open the profile on ${label}.`, code: "not_supported" }, 400);
        }
        const run =
          parsed.data.platform === "mastodon"
            ? follow ? followMastodonProfile : unfollowMastodonProfile
            : parsed.data.platform === "dev-null"
              ? follow ? followDevnullProfile : unfollowDevnullProfile
              : follow ? followBlueskyProfile : unfollowBlueskyProfile;
        return c.json(await run(auth.workspaceId, parsed.data));
      } catch (error) {
        return socialError(c, error);
      }
    });
  }

  for (const action of ["repost", "unrepost"] as const) {
    app.post(`/api/v1/social/feed/${action}`, async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "social:write")) return c.json(forbidden(), 403);
      const parsed = socialRepostInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: `Invalid ${action} request`, code: "bad_request" }, 400);
      try {
        const repost = action === "repost";
        const run =
          parsed.data.platform === "mastodon"
            ? repost ? boostMastodonStatus : unboostMastodonStatus
            : repost ? repostBlueskyPost : unrepostBlueskyPost;
        return c.json(await run(auth.workspaceId, parsed.data));
      } catch (error) {
        return socialError(c, error);
      }
    });
  }

  app.get(metaWebhook.META_WEBHOOK_PATH, async (c) => {
    const challenge = await metaWebhook.verifyMetaWebhook({
      mode: c.req.query("hub.mode"),
      token: c.req.query("hub.verify_token"),
      challenge: c.req.query("hub.challenge"),
    });
    return challenge ? c.text(challenge) : c.body(null, 403);
  });

  app.post(metaWebhook.META_WEBHOOK_PATH, async (c) => {
    const rawBody = await c.req.text();
    const workspaceId = await metaWebhook.metaWebhookWorkspace(rawBody, c.req.header("x-hub-signature-256"));
    if (!workspaceId) return c.body(null, 401);
    let delivery: unknown = null;
    try {
      delivery = JSON.parse(rawBody);
    } catch {
      return c.body(null, 400);
    }
    const mentions = metaWebhook.mentionsIn(delivery as Parameters<typeof metaWebhook.mentionsIn>[0]);
    // Answer Meta right away; look the mentions up after.
    void Promise.all(
      mentions.map(mention =>
        metaWebhook.recordMention(workspaceId, mention).catch(error => {
          console.warn("[meta-webhook] mention not recorded", error instanceof Error ? error.message : error);
        }),
      ),
    );
    return c.body(null, 200);
  });

  app.post("/api/v1/settings/social/meta/webhook-subscribe", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      return c.json(await metaWebhook.subscribeMetaWebhooks(auth.workspaceId));
    } catch (error) {
      return socialError(c, error);
    }
  });

  /** Stored Instagram mentions only (no Meta call), for Firm's unread dot. */
  app.get("/api/v1/social/notifications/mentions", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:read")) return c.json(forbidden(), 403);
    const accountKind = socialPlannedPostAccountKindSchema.safeParse(c.req.query("accountKind"));
    if (!accountKind.success) return c.json({ error: "Invalid mentions query", code: "bad_request" }, 400);
    const mentions = await metaWebhook.storedMentions(auth.workspaceId, accountKind.data);
    return c.json({ mentions: mentions.map(mention => ({ id: mention.id, createdAt: mention.createdAt })) });
  });

  app.post("/api/v1/social/notifications/reply", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "social:write")) return c.json(forbidden(), 403);
    const parsed = socialNotificationReplyInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Write a reply", code: "bad_request" }, 400);
    try {
      return c.json(await metaWebhook.replyToMention(auth.workspaceId, parsed.data));
    } catch (error) {
      return socialError(c, error);
    }
  });

  app.post("/api/v1/webhooks/social/zernio", async (c) => {
    const rawBody = await c.req.text();
    const headers = zernioHeadersFromRequest((name) => c.req.header(name));
    const secrets = await listZernioWebhookSecrets();
    const result = await handleZernioWebhookDelivery({
      rawBody,
      headers,
      secrets,
    });
    if (!result.ok) {
      return c.body(null, 400);
    }
    return c.body(null, 204);
  });
}

function threadsUnsupported(message: string): never {
  throw new ThreadsApiError(400, message, "threads_unsupported");
}

function isMetaPlatform(platform: string): platform is "facebook" | "instagram" {
  return platform === "facebook" || platform === "instagram";
}

function rejectBlueskyEdit(): never {
  throw new BlueskyApiError(
    400,
    "Bluesky posts can't be edited. Delete it and post again.",
    "not_supported",
  );
}

function socialError(c: Context, error: unknown) {
  if (
    error instanceof BlueskyApiError ||
    error instanceof MetaApiError ||
    error instanceof LinkedInApiError ||
    error instanceof ThreadsApiError ||
    error instanceof MastodonApiError ||
    error instanceof DevnullApiError ||
    error instanceof PostVideoError
  ) {
    const status =
      error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      error.status === 409 ||
      error.status === 429
        ? error.status
        : error.status >= 500
          ? 502
          : 400;
    return c.json(
      { error: error.message, code: error.code ?? "bad_request" },
      status,
    );
  }
  const message =
    error instanceof ZernioApiError
      ? error.message
      : error instanceof Error
        ? error.message
        : "Social request failed";
  if (error instanceof ZernioApiError && error.status === 404) {
    return c.json({ error: message, code: "not_found" }, 404);
  }
  return c.json({ error: message, code: "bad_request" }, 400);
}
