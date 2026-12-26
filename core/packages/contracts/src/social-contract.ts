import { initContract } from "@ts-rest/core";
import { z } from "zod";

import { badRequestSchema, errorSchema } from "./schemas.js";

export const socialCapabilitiesSchema = z.object({
  publish: z.boolean(),
  schedule: z.boolean(),
  editPost: z.boolean(),
  deletePost: z.boolean(),
  readComments: z.boolean(),
  replyComments: z.boolean(),
  hideComments: z.boolean(),
  deleteComments: z.boolean(),
  dms: z.boolean(),
  dmWebhooks: z.boolean(),
  analytics: z.enum(["none", "basic", "full"]),
  reviews: z.boolean(),
});

export const socialAccountSummarySchema = z.object({
  id: z.string(),
  platform: z.string(),
  handle: z.string().nullable(),
  displayName: z.string().nullable(),
  /** Public profile URL when the provider supplies one (used for LinkedIn vanity). */
  url: z.string().nullable(),
  /** Provider profile picture URL when the network supplies one. */
  avatarUrl: z.string().nullable(),
  /** Provider about/bio text when the network supplies one. */
  bio: z.string().nullable(),
  /** Provider follower count when the network supplies one. */
  followersCount: z.number().int().nonnegative().nullable(),
  disconnected: z.boolean(),
  needsReconnect: z.boolean(),
  capabilities: socialCapabilitiesSchema,
  /** Backend behind the account: `zernio` or a direct provider (`bluesky`). */
  provider: z.string().optional(),
  /** Personal profile vs business page bundle in Network. */
  accountKind: z.enum(["personal", "business"]).optional(),
});

/** Settings for the owned-account social provider (Zernio behind the adapter). */
export const socialSettingsSchema = z.object({
  apiKeyConfigured: z.boolean(),
  apiKeyPreview: z.string().nullable(),
  profileId: z.string().nullable(),
  webhookConfigured: z.boolean(),
  connected: z.boolean(),
  analyticsCursor: z.string().nullable(),
  accounts: z.array(socialAccountSummarySchema),
});

export const updateSocialSettingsSchema = z.object({
  /** Set to a new key, or empty string to clear. Omit to leave unchanged. */
  apiKey: z.string().optional(),
  /** Override profile id, or null/empty to clear. Omit to leave unchanged. */
  profileId: z.string().nullable().optional(),
});

export const socialTestConnectionResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  profileId: z.string().nullable(),
  accountCount: z.number().int().nullable(),
});

export const socialConnectAccountInputSchema = z.object({
  platform: z.string().min(1),
  redirectUrl: z.string().url().optional(),
  reconnectAccountId: z.string().optional(),
});

export const socialConnectAccountResultSchema = z.object({
  url: z.string().url(),
});

export type SocialCapabilities = z.infer<typeof socialCapabilitiesSchema>;
export type SocialAccountSummary = z.infer<typeof socialAccountSummarySchema>;
export type SocialSettings = z.infer<typeof socialSettingsSchema>;
export type UpdateSocialSettingsInput = z.infer<
  typeof updateSocialSettingsSchema
>;
export type SocialTestConnectionResult = z.infer<
  typeof socialTestConnectionResultSchema
>;
export type SocialConnectAccountInput = z.infer<
  typeof socialConnectAccountInputSchema
>;
export type SocialConnectAccountResult = z.infer<
  typeof socialConnectAccountResultSchema
>;

/** Platforms the Network Planned composer can target (desktop mock set). */
export const socialPlannedPostPlatformSchema = z.enum([
  "facebook",
  "instagram",
  "threads",
  "mastodon",
  "x",
  "linkedin",
  "bluesky",
  "dev-null",
]);

export const socialPlannedPostAccountKindSchema = z.enum([
  "personal",
  "business",
]);

/**
 * Platforms with a live Network backend: LinkedIn (Zernio) and Bluesky
 * (direct AT Protocol). Feed actions accept these; capabilities per account
 * decide what each one allows.
 */
export const socialLivePlatformSchema = z.enum([
  "linkedin",
  "bluesky",
  "facebook",
  "instagram",
  "threads",
  "mastodon",
  "dev-null",
]);
export type SocialLivePlatform = z.infer<typeof socialLivePlatformSchema>;

/** LinkedIn reaction types (Zernio / LinkedIn API names). */
export const linkedInReactionTypeSchema = z.enum([
  "LIKE",
  "PRAISE",
  "EMPATHY",
  "INTEREST",
  "APPRECIATION",
  "ENTERTAINMENT",
]);

export type LinkedInReactionType = z.infer<typeof linkedInReactionTypeSchema>;

export const linkedInPollDurationSchema = z.enum([
  "ONE_DAY",
  "THREE_DAYS",
  "SEVEN_DAYS",
  "FOURTEEN_DAYS",
]);

export const linkedInPollSchema = z.object({
  question: z.string().trim().min(1).max(140),
  options: z.array(z.string().trim().min(1).max(30)).min(2).max(4),
  duration: linkedInPollDurationSchema.default("SEVEN_DAYS"),
});

export type LinkedInPoll = z.infer<typeof linkedInPollSchema>;
export type LinkedInPollDuration = z.infer<typeof linkedInPollDurationSchema>;

/** Canonical attachment on a planned post (platform adapters decide layout). */
export const socialPlannedPostMediaKindSchema = z.enum([
  "image",
  "video",
  "document",
]);

export const socialPlannedPostMediaSchema = z.object({
  id: z.string().min(1),
  kind: socialPlannedPostMediaKindSchema,
  /** Authenticated download path — not a public CDN URL. */
  url: z.string().min(1),
  contentType: z.string().min(1),
  filename: z.string().nullable().optional(),
});

/** Base64 (or data-URL) upload payload for create/update. */
export const socialPlannedPostMediaUploadSchema = z.object({
  data: z.string().min(1),
  contentType: z.string().optional(),
  filename: z.string().optional(),
  kind: socialPlannedPostMediaKindSchema.optional(),
});

export const socialPlannedPostSchema = z.object({
  id: z.string().min(1),
  body: z.string(),
  accountKind: socialPlannedPostAccountKindSchema,
  platforms: z.array(socialPlannedPostPlatformSchema).min(1),
  media: z.array(socialPlannedPostMediaSchema).default([]),
  /** ISO timestamp when scheduled; null = unscheduled tray chip. */
  scheduledAt: z.string().datetime().nullable(),
  status: z.enum(["draft", "scheduled"]),
  /** LinkedIn first comment after publish (stored in engagement). */
  firstComment: z.string().nullable().optional(),
  /** LinkedIn poll (mutually exclusive with media/reshare when scheduled). */
  poll: linkedInPollSchema.nullable().optional(),
  /** Org geo-restriction countries (ISO alpha-2). */
  geoCountries: z.array(z.string()).nullable().optional(),
  /**
   * Core's own publish at scheduledAt (Bluesky, Facebook, Instagram).
   * LinkedIn goes through Zernio and isn't listed here.
   */
  published: z
    .object({
      state: z.enum(["publishing", "done", "partial", "failed", "retry"]),
      finishedAt: z.string().nullable(),
      results: z.array(
        z.object({
          platform: z.string(),
          ok: z.boolean(),
          postId: z.string().nullable(),
          error: z.string().nullable(),
        }),
      ),
    })
    .nullable()
    .optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const socialPlannedPostListSchema = z.object({
  posts: z.array(socialPlannedPostSchema),
});

export const createSocialPlannedPostSchema = z
  .object({
    body: z.string().default(""),
    accountKind: socialPlannedPostAccountKindSchema,
    platforms: z.array(socialPlannedPostPlatformSchema).min(1),
    scheduledAt: z.string().datetime().nullable().optional(),
    mediaUploads: z
      .array(socialPlannedPostMediaUploadSchema)
      .max(5)
      .optional(),
    firstComment: z.string().trim().max(3000).nullable().optional(),
    poll: linkedInPollSchema.nullable().optional(),
    geoCountries: z
      .array(z.string().trim().length(2))
      .max(25)
      .nullable()
      .optional(),
  })
  .refine(
    (value) =>
      value.body.trim().length > 0 ||
      (value.mediaUploads?.length ?? 0) > 0 ||
      Boolean(value.poll),
    { message: "Body, media, or poll is required" },
  );

export const updateSocialPlannedPostSchema = z
  .object({
    body: z.string().optional(),
    accountKind: socialPlannedPostAccountKindSchema.optional(),
    platforms: z.array(socialPlannedPostPlatformSchema).min(1).optional(),
    scheduledAt: z.string().datetime().nullable().optional(),
    /** Appended to existing media (max 5 total after merge). */
    mediaUploads: z
      .array(socialPlannedPostMediaUploadSchema)
      .max(5)
      .optional(),
    firstComment: z.string().trim().max(3000).nullable().optional(),
    poll: linkedInPollSchema.nullable().optional(),
    geoCountries: z
      .array(z.string().trim().length(2))
      .max(25)
      .nullable()
      .optional(),
  })
  .refine(
    (value) =>
      value.body !== undefined ||
      value.accountKind !== undefined ||
      value.platforms !== undefined ||
      value.scheduledAt !== undefined ||
      value.mediaUploads !== undefined ||
      value.firstComment !== undefined ||
      value.poll !== undefined ||
      value.geoCountries !== undefined,
    { message: "At least one field is required" },
  );

/** Bearer download path for a planned-post media blob. */
export function socialPlannedPostMediaPath(
  postId: string,
  mediaId: string,
): string {
  return `/api/v1/social/planned-posts/${encodeURIComponent(postId)}/media/${encodeURIComponent(mediaId)}`;
}

export type SocialPlannedPostPlatform = z.infer<
  typeof socialPlannedPostPlatformSchema
>;
export type SocialPlannedPostAccountKind = z.infer<
  typeof socialPlannedPostAccountKindSchema
>;
export type SocialPlannedPostMedia = z.infer<typeof socialPlannedPostMediaSchema>;
export type SocialPlannedPostMediaUpload = z.infer<
  typeof socialPlannedPostMediaUploadSchema
>;
export type SocialPlannedPost = z.infer<typeof socialPlannedPostSchema>;
export type SocialPlannedPostList = z.infer<typeof socialPlannedPostListSchema>;
export type CreateSocialPlannedPostInput = z.infer<
  typeof createSocialPlannedPostSchema
>;
export type UpdateSocialPlannedPostInput = z.infer<
  typeof updateSocialPlannedPostSchema
>;

/** Live Network inbox card — shaped for the desktop feed list. */
export const socialFeedPostSchema = z.object({
  id: z.string().min(1),
  authorName: z.string(),
  authorHandle: z.string(),
  /** Connected-account avatar (Zernio profilePicture) when available. */
  authorAvatarUrl: z.string().nullable().optional(),
  /** Connected-account follower count when the provider supplies one. */
  authorFollowersCount: z.number().int().nonnegative().nullable().optional(),
  authorVerified: z.boolean().optional(),
  platform: socialPlannedPostPlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  body: z.string(),
  imageUrl: z.string().nullable().optional(),
  imageAlt: z.string().nullable().optional(),
  createdAt: z.string(),
  replyCount: z.number().int().nonnegative(),
  repostCount: z.number().int().nonnegative(),
  likeCount: z.number().int().nonnegative(),
  /** LinkedIn “saves” on the post (personal analytics; usually 0 for org). */
  saveCount: z.number().int().nonnegative().default(0),
  permalink: z.string().nullable().optional(),
  feed: z.enum(["for-you", "following", "both"]).default("both"),
  /** The connected account already liked this post (when the provider says). */
  viewerLiked: z.boolean().optional(),
  /** You reposted (Bluesky) or boosted (Mastodon) it. */
  viewerReposted: z.boolean().optional(),
  /** Posted by the connected account itself (edit / delete allowed). */
  own: z.boolean().optional(),
});

export const socialFeedListSchema = z.object({
  /** `live` = provider response (may be empty). */
  source: z.enum(["live"]),
  platform: socialPlannedPostPlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  posts: z.array(socialFeedPostSchema),
});

export const socialFeedQuerySchema = z.object({
  platform: socialPlannedPostPlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
});

export type SocialFeedPost = z.infer<typeof socialFeedPostSchema>;
export type SocialFeedList = z.infer<typeof socialFeedListSchema>;
export type SocialFeedQuery = z.infer<typeof socialFeedQuerySchema>;

/** Comments on a live Network post (LinkedIn company page via Zernio). */
export const socialFeedCommentSchema = z.object({
  id: z.string().min(1),
  postId: z.string().min(1),
  authorName: z.string(),
  authorHandle: z.string(),
  authorAvatarUrl: z.string().nullable().optional(),
  authorVerified: z.boolean().optional(),
  body: z.string(),
  createdAt: z.string(),
  likeCount: z.number().int().nonnegative(),
});

export const socialFeedCommentsQuerySchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
});

export const socialFeedCommentsListSchema = z.object({
  source: z.enum(["live"]),
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string(),
  comments: z.array(socialFeedCommentSchema),
});

export type SocialFeedComment = z.infer<typeof socialFeedCommentSchema>;
export type SocialFeedCommentsQuery = z.infer<
  typeof socialFeedCommentsQuerySchema
>;
export type SocialFeedCommentsList = z.infer<
  typeof socialFeedCommentsListSchema
>;

/** Publish now to a connected LinkedIn account via Zernio. */
export const publishSocialPostInputSchema = z
  .object({
    platform: socialLivePlatformSchema,
    accountKind: socialPlannedPostAccountKindSchema,
    /** Caption / commentary. Empty allowed for pure reshare or poll-only. */
    body: z.string().trim().max(3000).default(""),
    /** Posted as the first comment after publish (links belong here). */
    firstComment: z.string().trim().max(3000).nullable().optional(),
    /** Organization pages only — ISO 3166-1 alpha-2, up to 25. */
    geoCountries: z
      .array(z.string().trim().length(2))
      .max(25)
      .nullable()
      .optional(),
    /** Repost an existing LinkedIn post (permalink or share/ugc URN). */
    reshareUrl: z.string().trim().min(1).nullable().optional(),
    /** Create a LinkedIn poll (mutually exclusive with reshare/media). */
    poll: linkedInPollSchema.nullable().optional(),
    /**
     * Public https image link (Facebook photo post; required for Instagram,
     * which has no text-only posts). Meta downloads it from this URL.
     */
    imageUrl: z.string().trim().url().max(2000).nullable().optional(),
    /**
     * Uploaded images (base64 or data URL), up to 4: Bluesky, Facebook and
     * Instagram (a carousel when more than one). Used instead of imageUrl.
     */
    images: z
      .array(
        z.object({
          data: z.string().min(1),
          contentType: z.string().optional(),
          filename: z.string().optional(),
          alt: z.string().trim().max(1000).optional(),
        }),
      )
      .max(4)
      .optional(),
  })
  .refine(
    (value) =>
      value.body.trim().length > 0 ||
      Boolean(value.reshareUrl?.trim()) ||
      Boolean(value.poll) ||
      Boolean(value.imageUrl) ||
      Boolean(value.images?.length),
    { message: "Body, image, reshare URL, or poll is required" },
  );

export const publishSocialPostResultSchema = z.object({
  posts: z.array(
    z.object({
      id: z.string(),
      platform: z.string(),
      accountId: z.string(),
      status: z.string(),
      text: z.string(),
      postedAt: z.string().nullable(),
    }),
  ),
});

export type PublishSocialPostInput = z.infer<typeof publishSocialPostInputSchema>;
export type PublishSocialPostResult = z.infer<
  typeof publishSocialPostResultSchema
>;

/** React to a live Network LinkedIn post (Zernio inbox like). */
export const likeSocialFeedPostInputSchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
  reactionType: linkedInReactionTypeSchema.optional(),
});

export const likeSocialFeedPostResultSchema = z.object({
  liked: z.boolean(),
  alreadyReacted: z.boolean().optional(),
  reactionType: z.string().optional(),
});

export const unlikeSocialFeedPostInputSchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
});

export const unlikeSocialFeedPostResultSchema = z.object({
  liked: z.literal(false),
});

export type LikeSocialFeedPostInput = z.infer<
  typeof likeSocialFeedPostInputSchema
>;
export type LikeSocialFeedPostResult = z.infer<
  typeof likeSocialFeedPostResultSchema
>;
export type UnlikeSocialFeedPostInput = z.infer<
  typeof unlikeSocialFeedPostInputSchema
>;
export type UnlikeSocialFeedPostResult = z.infer<
  typeof unlikeSocialFeedPostResultSchema
>;

/** Edit text on a live Network LinkedIn post (Zernio published-post edit). */
export const editSocialFeedPostInputSchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
  body: z.string().trim().min(1).max(3000),
});

export const editSocialFeedPostResultSchema = z.object({
  id: z.string().min(1),
  body: z.string(),
});

export type EditSocialFeedPostInput = z.infer<
  typeof editSocialFeedPostInputSchema
>;
export type EditSocialFeedPostResult = z.infer<
  typeof editSocialFeedPostResultSchema
>;

/**
 * Post a comment (or reply to a comment) on a LinkedIn company-page post.
 * Personal LinkedIn has no comments write API via Zernio.
 */
export const createSocialFeedCommentInputSchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
  body: z.string().trim().min(1).max(3000),
  /** When set, reply to this comment; otherwise top-level on the post. */
  parentCommentId: z.string().min(1).nullable().optional(),
});

export const createSocialFeedCommentResultSchema = socialFeedCommentSchema;

export const deleteSocialFeedCommentInputSchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
  commentId: z.string().min(1),
});

export const deleteSocialFeedCommentResultSchema = z.object({
  deleted: z.literal(true),
});

/** Unpublish/delete a Network-published LinkedIn post (Zernio `zernio-post:` id). */
export const deleteSocialFeedPostInputSchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
});

export const deleteSocialFeedPostResultSchema = z.object({
  deleted: z.literal(true),
});

export type CreateSocialFeedCommentInput = z.infer<
  typeof createSocialFeedCommentInputSchema
>;
export type CreateSocialFeedCommentResult = z.infer<
  typeof createSocialFeedCommentResultSchema
>;
export type DeleteSocialFeedCommentInput = z.infer<
  typeof deleteSocialFeedCommentInputSchema
>;
export type DeleteSocialFeedCommentResult = z.infer<
  typeof deleteSocialFeedCommentResultSchema
>;
export type DeleteSocialFeedPostInput = z.infer<
  typeof deleteSocialFeedPostInputSchema
>;
export type DeleteSocialFeedPostResult = z.infer<
  typeof deleteSocialFeedPostResultSchema
>;

/** React to a LinkedIn company-page comment. */
export const likeSocialFeedCommentInputSchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
  commentId: z.string().min(1),
  reactionType: linkedInReactionTypeSchema.optional(),
});

export const likeSocialFeedCommentResultSchema = z.object({
  liked: z.boolean(),
  reactionType: z.string().optional(),
});

export const unlikeSocialFeedCommentInputSchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
  commentId: z.string().min(1),
});

export const unlikeSocialFeedCommentResultSchema = z.object({
  liked: z.literal(false),
});

export type LikeSocialFeedCommentInput = z.infer<
  typeof likeSocialFeedCommentInputSchema
>;
export type LikeSocialFeedCommentResult = z.infer<
  typeof likeSocialFeedCommentResultSchema
>;
export type UnlikeSocialFeedCommentInput = z.infer<
  typeof unlikeSocialFeedCommentInputSchema
>;
export type UnlikeSocialFeedCommentResult = z.infer<
  typeof unlikeSocialFeedCommentResultSchema
>;

/** Individual reactors on a company-page post (org analytics only). */
export const socialFeedPostReactionSchema = z.object({
  id: z.string().min(1),
  reactionType: z.string(),
  name: z.string(),
  headline: z.string().nullable().optional(),
  profileUrl: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
});

export const socialFeedPostReactionsQuerySchema = z.object({
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const socialFeedPostReactionsListSchema = z.object({
  source: z.literal("live"),
  platform: socialLivePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string(),
  reactions: z.array(socialFeedPostReactionSchema),
});

export type SocialFeedPostReaction = z.infer<
  typeof socialFeedPostReactionSchema
>;
export type SocialFeedPostReactionsQuery = z.infer<
  typeof socialFeedPostReactionsQuerySchema
>;
export type SocialFeedPostReactionsList = z.infer<
  typeof socialFeedPostReactionsListSchema
>;

/** Resolve a LinkedIn profile/company URL to mention markup. */
export const resolveSocialLinkedInMentionQuerySchema = z.object({
  platform: z.literal("linkedin"),
  accountKind: socialPlannedPostAccountKindSchema,
  url: z.string().trim().min(1).max(500),
});

export const resolveSocialLinkedInMentionResultSchema = z.object({
  url: z.string(),
  mentionFormat: z.string().nullable(),
  displayName: z.string().nullable().optional(),
});

export type ResolveSocialLinkedInMentionQuery = z.infer<
  typeof resolveSocialLinkedInMentionQuerySchema
>;
export type ResolveSocialLinkedInMentionResult = z.infer<
  typeof resolveSocialLinkedInMentionResultSchema
>;

/** Network Analytics page — LinkedIn via Zernio (7d / 30d). */
export const socialAnalyticsPeriodSchema = z.enum(["7d", "30d"]);
export const socialAnalyticsPlatformFilterSchema = z.enum([
  "all",
  "linkedin",
  "bluesky",
  "facebook",
  "instagram",
  "threads",
  "mastodon",
  "dev-null",
]);
export const socialAnalyticsMetricIdSchema = z.enum([
  "impressions",
  "engagement",
  "reach",
  "followers",
]);

export const socialAnalyticsQuerySchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
  period: socialAnalyticsPeriodSchema.default("7d"),
  platform: socialAnalyticsPlatformFilterSchema.default("all"),
});

export const socialAnalyticsPointSchema = z.object({
  date: z.string().min(1),
  label: z.string().min(1),
  value: z.number(),
});

export const socialAnalyticsMetricSchema = z.object({
  id: socialAnalyticsMetricIdSchema,
  label: z.string(),
  valueLabel: z.string(),
  deltaLabel: z.string(),
  delta: z.enum(["up", "down", "flat"]),
  valueFormat: z.enum(["count", "percent"]),
  series: z.array(socialAnalyticsPointSchema),
});

export const socialAnalyticsPlatformBreakdownSchema = z.object({
  id: socialLivePlatformSchema,
  label: z.string(),
  impressionsLabel: z.string(),
  engagementLabel: z.string(),
  followersLabel: z.string(),
  sharePercent: z.number().int().min(0).max(100),
});

export const socialAnalyticsTopPostSchema = z.object({
  id: z.string().min(1),
  postId: z.string().min(1),
  title: z.string(),
  platform: socialLivePlatformSchema,
  impressionsLabel: z.string(),
  engagementLabel: z.string(),
  engagementRateLabel: z.string(),
});

export const socialAnalyticsSnapshotSchema = z.object({
  source: z.literal("live"),
  accountKind: socialPlannedPostAccountKindSchema,
  period: socialAnalyticsPeriodSchema,
  platform: socialAnalyticsPlatformFilterSchema,
  subtitle: z.string(),
  periodLabel: z.string(),
  hasAnalyticsAccess: z.boolean(),
  metrics: z.array(socialAnalyticsMetricSchema),
  platformBreakdown: z.array(socialAnalyticsPlatformBreakdownSchema),
  topPosts: z.array(socialAnalyticsTopPostSchema),
  /** Cumulative engagement series for the leading top post (chart “Top post”). */
  topPostSeries: z.array(socialAnalyticsPointSchema),
  topPostTitle: z.string().nullable(),
});

export type SocialAnalyticsPeriod = z.infer<typeof socialAnalyticsPeriodSchema>;
export type SocialAnalyticsPlatformFilter = z.infer<
  typeof socialAnalyticsPlatformFilterSchema
>;
export type SocialAnalyticsMetricId = z.infer<
  typeof socialAnalyticsMetricIdSchema
>;
export type SocialAnalyticsQuery = z.infer<typeof socialAnalyticsQuerySchema>;
export type SocialAnalyticsPoint = z.infer<typeof socialAnalyticsPointSchema>;
export type SocialAnalyticsMetric = z.infer<typeof socialAnalyticsMetricSchema>;
export type SocialAnalyticsPlatformBreakdown = z.infer<
  typeof socialAnalyticsPlatformBreakdownSchema
>;
export type SocialAnalyticsTopPost = z.infer<
  typeof socialAnalyticsTopPostSchema
>;
export type SocialAnalyticsSnapshot = z.infer<
  typeof socialAnalyticsSnapshotSchema
>;

/** Sign in a Bluesky account (handle or email + app password). */
export const connectBlueskyAccountInputSchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
  identifier: z.string().trim().min(3).max(253),
  appPassword: z.string().trim().min(4).max(200),
  /** PDS host for self-hosted accounts; defaults to bsky.social. */
  service: z.string().trim().url().optional(),
});
export type ConnectBlueskyAccountInput = z.infer<
  typeof connectBlueskyAccountInputSchema
>;

/** Platforms with Explore: other people's posts, search, trending, follow. */
export const socialExplorePlatformSchema = z.enum(["bluesky", "mastodon", "dev-null", "instagram", "threads"]);
export type SocialExplorePlatform = z.infer<typeof socialExplorePlatformSchema>;

/** Other people's posts: search results or the home timeline. */
export const socialDiscoverPostsQuerySchema = z.object({
  platform: socialExplorePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  /** Search text; omit for the account's following timeline. */
  q: z.string().trim().max(200).optional(),
  cursor: z.string().max(500).optional(),
});
export const socialDiscoverPostsListSchema = z.object({
  source: z.literal("live"),
  platform: socialExplorePlatformSchema,
  /** The account looked up, when the search was for one (Instagram). */
  profile: z
    .object({
      /** Id the follow route takes; null where Firm can't follow (Instagram). */
      id: z.string().nullable().optional(),
      name: z.string(),
      handle: z.string(),
      avatarUrl: z.string().nullable(),
      bio: z.string().nullable().optional(),
      followersCount: z.number().nullable(),
      postsCount: z.number().nullable(),
      following: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  posts: z.array(socialFeedPostSchema),
  cursor: z.string().nullable(),
});
export type SocialDiscoverPostsQuery = z.infer<
  typeof socialDiscoverPostsQuerySchema
>;
export type SocialDiscoverPostsList = z.infer<
  typeof socialDiscoverPostsListSchema
>;

export const socialNotificationSchema = z.object({
  id: z.string().min(1),
  reason: z.enum([
    "like",
    "repost",
    "follow",
    "mention",
    "reply",
    "quote",
    "other",
  ]),
  authorName: z.string(),
  authorHandle: z.string(),
  authorAvatarUrl: z.string().nullable(),
  /** Text of the reply / mention / quote, when there is one. */
  body: z.string().nullable(),
  /** Feed post id the notification is about, when there is one. */
  postId: z.string().nullable(),
  /** Link to it on the platform, when Firm can't open it itself. */
  permalink: z.string().nullable().optional(),
  /** Firm can reply to it from Notifications (Instagram mentions). */
  replyable: z.boolean().optional(),
  createdAt: z.string(),
  read: z.boolean(),
});

export const socialNotificationReplyInputSchema = z.object({
  platform: z.literal("instagram"),
  accountKind: socialPlannedPostAccountKindSchema,
  notificationId: z.string().min(1).max(200),
  text: z.string().trim().min(1).max(2200),
});
export const socialNotificationsListSchema = z.object({
  source: z.literal("live"),
  platform: z.enum(["bluesky", "facebook", "instagram", "threads", "mastodon", "dev-null"]),
  notifications: z.array(socialNotificationSchema),
});
export type SocialNotification = z.infer<typeof socialNotificationSchema>;
export type SocialNotificationsList = z.infer<
  typeof socialNotificationsListSchema
>;

export const socialSuggestedProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  handle: z.string(),
  bio: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  following: z.boolean(),
});
export const socialTrendingTopicSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  /** Short context line (category or summary). */
  description: z.string().nullable(),
  url: z.string().nullable(),
});
export const socialDiscoverSummarySchema = z.object({
  source: z.literal("live"),
  platform: socialExplorePlatformSchema,
  suggestions: z.array(socialSuggestedProfileSchema),
  trending: z.array(socialTrendingTopicSchema),
});
export type SocialSuggestedProfile = z.infer<
  typeof socialSuggestedProfileSchema
>;
export type SocialTrendingTopic = z.infer<typeof socialTrendingTopicSchema>;
export type SocialDiscoverSummary = z.infer<
  typeof socialDiscoverSummarySchema
>;

export const socialFollowInputSchema = z.object({
  platform: socialExplorePlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  /** Profile id to follow or unfollow (Bluesky DID, Mastodon account id, dev-null handle). */
  profileId: z.string().min(1).max(300),
});

/** Repost (Bluesky) or boost (Mastodon) someone's post. */
export const socialRepostInputSchema = z.object({
  platform: z.enum(["bluesky", "mastodon"]),
  accountKind: socialPlannedPostAccountKindSchema,
  postId: z.string().min(1).max(500),
});

const c = initContract();

export const socialContract = c.router({
  getSocialSettings: {
    method: "GET",
    path: "/api/v1/settings/social",
    responses: {
      200: socialSettingsSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Get social (owned-account) integration settings",
  },
  updateSocialSettings: {
    method: "PATCH",
    path: "/api/v1/settings/social",
    body: updateSocialSettingsSchema,
    responses: {
      200: socialSettingsSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Update social API key / profile",
  },
  testSocialConnection: {
    method: "GET",
    path: "/api/v1/settings/social/test",
    responses: {
      200: socialTestConnectionResultSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Test social provider connection",
  },
  syncSocialAccounts: {
    method: "POST",
    path: "/api/v1/settings/social/sync-accounts",
    body: z.undefined().optional(),
    responses: {
      200: socialSettingsSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Sync connected social accounts from the provider",
  },
  connectSocialAccount: {
    method: "POST",
    path: "/api/v1/settings/social/connect",
    body: socialConnectAccountInputSchema,
    responses: {
      200: socialConnectAccountResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Start headless connect for a social platform account",
  },
  disconnectSocialAccount: {
    method: "POST",
    path: "/api/v1/settings/social/accounts/:accountId/disconnect",
    pathParams: z.object({ accountId: z.string().min(1) }),
    body: z.undefined().optional(),
    responses: {
      200: socialSettingsSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Disconnect a social account",
  },
  listSocialPlannedPosts: {
    method: "GET",
    path: "/api/v1/social/planned-posts",
    responses: {
      200: socialPlannedPostListSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "List local Network Planned posts (draft + scheduled)",
  },
  createSocialPlannedPost: {
    method: "POST",
    path: "/api/v1/social/planned-posts",
    body: createSocialPlannedPostSchema,
    responses: {
      201: socialPlannedPostSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Create a local Network Planned post",
  },
  updateSocialPlannedPost: {
    method: "PATCH",
    path: "/api/v1/social/planned-posts/:id",
    pathParams: z.object({ id: z.string().min(1) }),
    body: updateSocialPlannedPostSchema,
    responses: {
      200: socialPlannedPostSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
      404: errorSchema,
    },
    summary: "Update a local Network Planned post",
  },
  deleteSocialPlannedPost: {
    method: "DELETE",
    path: "/api/v1/social/planned-posts/:id",
    pathParams: z.object({ id: z.string().min(1) }),
    body: z.undefined().optional(),
    responses: {
      204: z.undefined().optional(),
      401: errorSchema,
      403: errorSchema,
      404: errorSchema,
    },
    summary: "Soft-delete a local Network Planned post",
  },
  getSocialPlannedPostMedia: {
    method: "GET",
    path: "/api/v1/social/planned-posts/:id/media/:mediaId",
    pathParams: z.object({
      id: z.string().min(1),
      mediaId: z.string().min(1),
    }),
    responses: {
      200: z.any(),
      401: errorSchema,
      403: errorSchema,
      404: errorSchema,
    },
    summary: "Download planned-post media bytes (Bearer auth)",
  },
  listSocialFeedPosts: {
    method: "GET",
    path: "/api/v1/social/feed",
    query: socialFeedQuerySchema,
    responses: {
      200: socialFeedListSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary:
      "List live Network inbox posts for a connected platform account (LinkedIn first)",
  },
  listSocialFeedComments: {
    method: "GET",
    path: "/api/v1/social/feed/comments",
    query: socialFeedCommentsQuerySchema,
    responses: {
      200: socialFeedCommentsListSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary:
      "List comments on a live Network LinkedIn company-page post (Zernio inbox)",
  },
  publishSocialPost: {
    method: "POST",
    path: "/api/v1/social/publish",
    body: publishSocialPostInputSchema,
    responses: {
      200: publishSocialPostResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Publish now to a connected LinkedIn account (Zernio)",
  },
  likeSocialFeedPost: {
    method: "POST",
    path: "/api/v1/social/feed/like",
    body: likeSocialFeedPostInputSchema,
    responses: {
      200: likeSocialFeedPostResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Like (react to) a live Network LinkedIn post via Zernio",
  },
  unlikeSocialFeedPost: {
    method: "POST",
    path: "/api/v1/social/feed/unlike",
    body: unlikeSocialFeedPostInputSchema,
    responses: {
      200: unlikeSocialFeedPostResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Remove a LinkedIn reaction from a live Network post via Zernio",
  },
  editSocialFeedPost: {
    method: "POST",
    path: "/api/v1/social/feed/edit",
    body: editSocialFeedPostInputSchema,
    responses: {
      200: editSocialFeedPostResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary:
      "Edit text on a live Network LinkedIn post published through Zernio",
  },
  createSocialFeedComment: {
    method: "POST",
    path: "/api/v1/social/feed/comments",
    body: createSocialFeedCommentInputSchema,
    responses: {
      201: createSocialFeedCommentResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary:
      "Comment or reply on a LinkedIn company-page post via Zernio inbox",
  },
  deleteSocialFeedComment: {
    method: "POST",
    path: "/api/v1/social/feed/comments/delete",
    body: deleteSocialFeedCommentInputSchema,
    responses: {
      200: deleteSocialFeedCommentResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Delete a LinkedIn company-page comment via Zernio",
  },
  deleteSocialFeedPost: {
    method: "POST",
    path: "/api/v1/social/feed/delete",
    body: deleteSocialFeedPostInputSchema,
    responses: {
      200: deleteSocialFeedPostResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary:
      "Unpublish/delete a Network-published LinkedIn post via Zernio",
  },
  getSocialAnalytics: {
    method: "GET",
    path: "/api/v1/social/analytics",
    query: socialAnalyticsQuerySchema,
    responses: {
      200: socialAnalyticsSnapshotSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary:
      "LinkedIn analytics snapshot for Network Analytics (Zernio daily + post stats)",
  },
  likeSocialFeedComment: {
    method: "POST",
    path: "/api/v1/social/feed/comments/like",
    body: likeSocialFeedCommentInputSchema,
    responses: {
      200: likeSocialFeedCommentResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "React to a LinkedIn company-page comment via Zernio",
  },
  unlikeSocialFeedComment: {
    method: "POST",
    path: "/api/v1/social/feed/comments/unlike",
    body: unlikeSocialFeedCommentInputSchema,
    responses: {
      200: unlikeSocialFeedCommentResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Remove a reaction from a LinkedIn company-page comment",
  },
  listSocialFeedPostReactions: {
    method: "GET",
    path: "/api/v1/social/feed/reactions",
    query: socialFeedPostReactionsQuerySchema,
    responses: {
      200: socialFeedPostReactionsListSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary:
      "List reactors on a LinkedIn company-page post (org analytics only)",
  },
  resolveSocialLinkedInMention: {
    method: "GET",
    path: "/api/v1/social/linkedin/mentions",
    query: resolveSocialLinkedInMentionQuerySchema,
    responses: {
      200: resolveSocialLinkedInMentionResultSchema,
      400: badRequestSchema,
      401: errorSchema,
      403: errorSchema,
    },
    summary: "Resolve a LinkedIn profile/company URL to @mention markup",
  },
});

/** A Facebook Page the signed-in Meta user manages (with its Instagram). */
export const metaPageSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  pictureUrl: z.string().nullable(),
  followersCount: z.number().int().nonnegative().nullable(),
  instagram: z
    .object({
      id: z.string().min(1),
      username: z.string(),
      pictureUrl: z.string().nullable(),
      followersCount: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
});

export const metaAssignmentSchema = z.object({
  pageId: z.string().min(1),
  facebook: z.boolean(),
  instagram: z.boolean(),
});

/** Settings → Facebook & Instagram (Meta app + connected Pages). */
export const metaSettingsSchema = z.object({
  appConfigured: z.boolean(),
  appId: z.string().nullable(),
  appSecretPreview: z.string().nullable(),
  /** Facebook Login for Business configuration id (optional). */
  configId: z.string().nullable(),
  /** A Meta user signed in and granted Page access. */
  signedIn: z.boolean(),
  userName: z.string().nullable(),
  /** Long-lived user token expiry; Page tokens keep working after it. */
  userTokenExpiresAt: z.string().nullable(),
  pages: z.array(metaPageSchema),
  assignments: z.object({
    personal: metaAssignmentSchema.nullable(),
    business: metaAssignmentSchema.nullable(),
  }),
  graphVersion: z.string(),
  /** Where Meta sends webhooks (Instagram mentions) and the verify token its dashboard asks for. */
  webhook: z
    .object({ callbackUrl: z.string().nullable(), verifyToken: z.string().nullable() })
    .optional(),
});

export const updateMetaSettingsInputSchema = z.object({
  appId: z
    .string()
    .trim()
    .regex(/^\d{5,25}$/, "App ID is the number on your Meta app's dashboard")
    .optional(),
  appSecret: z.string().trim().min(16).max(128).optional(),
  configId: z.string().trim().max(40).nullable().optional(),
});

export const metaAuthorizeInputSchema = z.object({
  /** Firm's callback URL; must be listed as a Valid OAuth Redirect URI. */
  redirectUri: z.string().trim().url().max(500),
});

export const metaAuthorizeResultSchema = z.object({ url: z.string().url() });

export const metaCallbackInputSchema = z.object({
  code: z.string().min(1).max(2000),
  state: z.string().min(1).max(200),
  /** Optional: core uses the redirect URI it stored with the state. */
  redirectUri: z.string().trim().url().max(500).optional(),
});

export const metaAssignInputSchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
  /** null removes Facebook + Instagram from this bundle. */
  pageId: z.string().min(1).nullable(),
  facebook: z.boolean().default(true),
  instagram: z.boolean().default(true),
});

export type MetaPage = z.infer<typeof metaPageSchema>;
export type MetaAssignment = z.infer<typeof metaAssignmentSchema>;
export type MetaSettings = z.infer<typeof metaSettingsSchema>;
export type UpdateMetaSettingsInput = z.infer<typeof updateMetaSettingsInputSchema>;
export type MetaAuthorizeInput = z.infer<typeof metaAuthorizeInputSchema>;
export type MetaCallbackInput = z.infer<typeof metaCallbackInputSchema>;
export type MetaAssignInput = z.infer<typeof metaAssignInputSchema>;

/** Direct LinkedIn (your own LinkedIn app). What a bundle posts as. */
export const linkedInTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("member") }),
  z.object({ type: z.literal("organization"), organizationId: z.string().regex(/^\d{1,20}$/) }),
]);

export const linkedInOrganizationSchema = z.object({
  id: z.string(),
  name: z.string(),
  logoUrl: z.string().nullable(),
});

export const linkedInSettingsSchema = z.object({
  appConfigured: z.boolean(),
  clientId: z.string().nullable(),
  clientSecretPreview: z.string().nullable(),
  /** Community Management API approved: sign-in asks for company pages. */
  organizationsEnabled: z.boolean(),
  signedIn: z.boolean(),
  memberName: z.string().nullable(),
  memberAvatarUrl: z.string().nullable(),
  tokenExpiresAt: z.string().nullable(),
  organizations: z.array(linkedInOrganizationSchema),
  assignments: z.object({
    personal: linkedInTargetSchema.nullable(),
    business: linkedInTargetSchema.nullable(),
  }),
  scopes: z.array(z.string()),
  apiVersion: z.string(),
});

export const updateLinkedInSettingsInputSchema = z
  .object({
    clientId: z.string().trim().min(6).max(64).optional(),
    clientSecret: z.string().trim().min(8).max(256).optional(),
    organizationsEnabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "Nothing to update" });

export const linkedInAuthorizeInputSchema = z.object({
  redirectUri: z.string().url().max(500),
});

export const linkedInCallbackInputSchema = z.object({
  code: z.string().min(1).max(2000),
  state: z.string().min(1).max(200),
});

export const linkedInAssignInputSchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
  target: linkedInTargetSchema.nullable(),
});

export type LinkedInTarget = z.infer<typeof linkedInTargetSchema>;
export type LinkedInOrganization = z.infer<typeof linkedInOrganizationSchema>;
export type LinkedInSettings = z.infer<typeof linkedInSettingsSchema>;
export type UpdateLinkedInSettingsInput = z.infer<typeof updateLinkedInSettingsInputSchema>;
export type LinkedInCallbackInput = z.infer<typeof linkedInCallbackInputSchema>;
export type LinkedInAssignInput = z.infer<typeof linkedInAssignInputSchema>;

/** Direct Threads (the Threads use case of your Meta app). */
export const threadsAccountSchema = z.object({
  userId: z.string(),
  username: z.string(),
  avatarUrl: z.string().nullable(),
  tokenExpiresAt: z.string().nullable(),
});

export const threadsSettingsSchema = z.object({
  appConfigured: z.boolean(),
  appId: z.string().nullable(),
  appSecretPreview: z.string().nullable(),
  accounts: z.object({
    personal: threadsAccountSchema.nullable(),
    business: threadsAccountSchema.nullable(),
  }),
  scopes: z.array(z.string()),
});

export const updateThreadsSettingsInputSchema = z
  .object({
    appId: z.string().trim().regex(/^\d{5,25}$/).optional(),
    appSecret: z.string().trim().min(16).max(128).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "Nothing to update" });

export const threadsAuthorizeInputSchema = z.object({
  redirectUri: z.string().url().max(500),
  accountKind: socialPlannedPostAccountKindSchema,
});

export const threadsCallbackInputSchema = z.object({
  code: z.string().min(1).max(2000),
  state: z.string().min(1).max(200),
});

export const threadsDisconnectInputSchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
});

export type ThreadsAccount = z.infer<typeof threadsAccountSchema>;
export type ThreadsSettings = z.infer<typeof threadsSettingsSchema>;
export type UpdateThreadsSettingsInput = z.infer<typeof updateThreadsSettingsInputSchema>;
export type ThreadsCallbackInput = z.infer<typeof threadsCallbackInputSchema>;

/** Direct Mastodon (any server; Firm registers itself there on sign-in). */
export const mastodonInstanceSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform(value => value.replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
  .pipe(z.string().regex(/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z]{2,63}$/, "Enter a server like mastodon.social"));

export const mastodonAccountSchema = z.object({
  instance: z.string(),
  accountId: z.string(),
  username: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  url: z.string().nullable(),
});

export const mastodonSettingsSchema = z.object({
  accounts: z.object({
    personal: mastodonAccountSchema.nullable(),
    business: mastodonAccountSchema.nullable(),
  }),
  scopes: z.array(z.string()),
});

export const mastodonAuthorizeInputSchema = z.object({
  instance: mastodonInstanceSchema,
  redirectUri: z.string().url().max(500),
  accountKind: socialPlannedPostAccountKindSchema,
});

export const mastodonCallbackInputSchema = z.object({
  code: z.string().min(1).max(2000),
  state: z.string().min(1).max(200),
});

export const mastodonDisconnectInputSchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
});

export type MastodonAccount = z.infer<typeof mastodonAccountSchema>;
export type MastodonSettings = z.infer<typeof mastodonSettingsSchema>;

/** Direct dev-null.sh: Firm signs in as a device with its own key. */
export const devnullAccountSchema = z.object({
  userId: z.string(),
  handle: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  url: z.string().nullable(),
  fingerprint: z.string(),
});

export const devnullSettingsSchema = z.object({
  accounts: z.object({
    personal: devnullAccountSchema.nullable(),
    business: devnullAccountSchema.nullable(),
  }),
});

export const devnullAuthorizeInputSchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
});

/** The link the browser ended on after approving (http://127.0.0.1:…?code=…&state=…). */
export const devnullCallbackInputSchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
  link: z.string().trim().min(1).max(2048),
});

export const devnullDisconnectInputSchema = z.object({
  accountKind: socialPlannedPostAccountKindSchema,
});

export type DevnullAccount = z.infer<typeof devnullAccountSchema>;
export type DevnullSettings = z.infer<typeof devnullSettingsSchema>;

/** Direct messages in Network. Facebook and Instagram DMs come through Chatwoot on the Messages page. */
export const socialDmPlatformSchema = z.enum(["bluesky", "mastodon", "dev-null"]);
export const socialConversationSchema = z.object({
  id: z.string().min(1),
  platform: socialDmPlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  participantId: z.string(),
  participantName: z.string(),
  participantHandle: z.string().nullable(),
  participantAvatarUrl: z.string().nullable(),
  snippet: z.string().nullable(),
  snippetFromMe: z.boolean(),
  updatedAt: z.string(),
  unreadCount: z.number(),
});
export const socialConversationsListSchema = z.object({
  source: z.literal("live"),
  platform: socialDmPlatformSchema,
  conversations: z.array(socialConversationSchema),
});
export const socialDirectMessageSchema = z.object({
  id: z.string(),
  fromMe: z.boolean(),
  text: z.string(),
  imageUrl: z.string().nullable(),
  createdAt: z.string(),
});
export const socialConversationMessagesSchema = z.object({
  conversationId: z.string(),
  messages: z.array(socialDirectMessageSchema),
});
export const socialSendDirectMessageInputSchema = z.object({
  platform: socialDmPlatformSchema,
  accountKind: socialPlannedPostAccountKindSchema,
  /** Newest message in the thread (Mastodon replies to it). */
  replyToId: z.string().max(200).optional(),
  text: z.string().trim().min(1).max(4000),
});
export type SocialDmPlatform = z.infer<typeof socialDmPlatformSchema>;
export type SocialConversation = z.infer<typeof socialConversationSchema>;
export type SocialConversationsList = z.infer<typeof socialConversationsListSchema>;
export type SocialDirectMessage = z.infer<typeof socialDirectMessageSchema>;
export type SocialConversationMessages = z.infer<typeof socialConversationMessagesSchema>;

/** Network "Saved": posts (full copy), searches and accounts. */
export const socialSavedKindSchema = z.enum(["post", "search", "account"]);
export const socialSavedItemSchema = z.object({
  id: z.string(),
  kind: socialSavedKindSchema,
  platform: z.string(),
  accountKind: socialPlannedPostAccountKindSchema,
  /** For a post. */
  post: socialFeedPostSchema.nullable(),
  /** For a search: what was typed, like "#design" or "@natgeo". */
  query: z.string().nullable(),
  /** For an account. */
  account: z.object({ handle: z.string(), name: z.string(), avatarUrl: z.string().nullable() }).nullable(),
  createdAt: z.string(),
  /** Searches and accounts: posts newer than the last time it was opened. */
  newCount: z.number(),
  lastSeenAt: z.string().nullable(),
  checkedAt: z.string().nullable(),
  /** Why the last check failed, when it did. */
  checkError: z.string().nullable(),
});
export const socialSavedListSchema = z.object({ items: z.array(socialSavedItemSchema) });
export const socialSaveInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("post"), accountKind: socialPlannedPostAccountKindSchema, post: socialFeedPostSchema }),
  z.object({
    kind: z.literal("search"),
    platform: z.string().min(1).max(40),
    accountKind: socialPlannedPostAccountKindSchema,
    query: z.string().trim().min(1).max(200),
  }),
  z.object({
    kind: z.literal("account"),
    platform: z.string().min(1).max(40),
    accountKind: socialPlannedPostAccountKindSchema,
    handle: z.string().trim().min(1).max(300),
    name: z.string().trim().max(300).optional(),
    avatarUrl: z.string().max(2000).nullable().optional(),
  }),
]);
export const socialUnsaveInputSchema = z.object({ id: z.string().min(1).max(600) });
export type SocialSavedItem = z.infer<typeof socialSavedItemSchema>;
export type SocialSaveInput = z.infer<typeof socialSaveInputSchema>;
