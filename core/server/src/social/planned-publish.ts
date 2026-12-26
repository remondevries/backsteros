/**
 * Publishes scheduled Network posts to the direct providers (Bluesky,
 * Facebook, Instagram, and LinkedIn for bundles connected directly) when
 * their time comes. LinkedIn through Zernio is scheduled there instead.
 *
 * social_posts isn't replicated, so each planned post lives on one core and
 * that core publishes it. A row is claimed with one conditional UPDATE, so a
 * post can't go out twice even if two ticks overlap.
 */

import { and, eq, sql } from "drizzle-orm";

import { db } from "../db/index.js";
import { socialPosts } from "../db/schema.js";
import { appendOpsLog } from "../lib/ops-log-buffer.js";
import { parseStoredSocialPostMedia, readSocialPostMediaBytes } from "./planned-post-media.js";
import { LOCAL_PLANNED_PROVIDER, parseDirectPublish } from "./planned-posts-map.js";
import { publishBlueskyPost } from "./providers/bluesky/index.js";
import { hasDirectLinkedIn, publishLinkedInPost } from "./providers/linkedin/index.js";
import { publishThreadsPost } from "./providers/threads/index.js";
import { publishMastodonPost } from "./providers/mastodon/index.js";
import { publishDevnullPost } from "./providers/devnull/index.js";
import { plannedPostScheduledOnZernio } from "./planned-posts.js";
import { publishMetaPost } from "./providers/meta/service.js";
import { MAX_POST_IMAGES, type PostImage } from "./providers/publish-images.js";
import { sniffVideo, type PostVideo } from "./providers/publish-video.js";

export const DIRECT_PLANNED_PLATFORMS = ["bluesky", "facebook", "instagram", "threads", "mastodon", "linkedin", "dev-null"] as const;
type DirectPlatform = (typeof DIRECT_PLANNED_PLATFORMS)[number];

/** Posts more than this late are left alone (the core was off too long). */
const LATE_LIMIT_MS = 12 * 60 * 60 * 1000;
/** A claim this old never finished (the process died): mark it failed. */
const STUCK_MS = 30 * 60 * 1000;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export type PublishResult = { platform: string; ok: boolean; postId: string | null; error: string | null };

type Row = typeof socialPosts.$inferSelect;

function isDirect(platform: string): platform is DirectPlatform {
  return (DIRECT_PLANNED_PLATFORMS as readonly string[]).includes(platform);
}

/**
 * Platforms core publishes for this post: the direct ones, plus LinkedIn
 * when the bundle posts to it directly.
 */
export function directTargets(targets: readonly string[], linkedInDirect: boolean): DirectPlatform[] {
  return [...new Set(targets)].filter(isDirect).filter(platform => platform !== "linkedin" || linkedInDirect);
}

/** Direct platforms still to publish: targets minus earlier successes. */
export function platformsToPublish(direct: readonly DirectPlatform[], previous: readonly PublishResult[]): DirectPlatform[] {
  const done = new Set(previous.filter(result => result.ok).map(result => result.platform));
  return direct.filter(platform => !done.has(platform));
}

/** Overall state once every direct platform has an answer. */
export function publishState(
  direct: readonly DirectPlatform[],
  results: readonly PublishResult[],
): "done" | "partial" | "failed" {
  const ok = direct.filter(platform => results.some(result => result.platform === platform && result.ok));
  if (ok.length === direct.length) return "done";
  return ok.length ? "partial" : "failed";
}

/** Merge new results over old ones, one entry per platform. */
export function mergeResults(previous: readonly PublishResult[], next: readonly PublishResult[]): PublishResult[] {
  const byPlatform = new Map(previous.map(result => [result.platform, result]));
  for (const result of next) byPlatform.set(result.platform, result);
  return [...byPlatform.values()];
}

async function claim(row: Row): Promise<boolean> {
  const startedAt = new Date().toISOString();
  const claimed = await db.execute(sql`
    UPDATE social_posts
    SET engagement = jsonb_set(
      coalesce(engagement, '{}'::jsonb),
      '{directPublish}',
      jsonb_build_object(
        'state', 'publishing',
        'startedAt', ${startedAt}::text,
        'results', coalesce(engagement->'directPublish'->'results', '[]'::jsonb)
      )
    )
    WHERE id = ${row.id}
      AND workspace_id = ${row.workspaceId}
      AND deleted_at IS NULL
      AND (engagement->'directPublish' IS NULL OR engagement->'directPublish'->>'state' = 'retry')
    RETURNING id
  `);
  return (claimed as unknown as unknown[]).length > 0;
}

async function finish(row: Row, patch: Record<string, unknown>, everyTarget: boolean) {
  await db.execute(sql`
    UPDATE social_posts
    SET engagement = jsonb_set(coalesce(engagement, '{}'::jsonb), '{directPublish}', ${JSON.stringify(patch)}::jsonb),
        status = ${patch.state === "done" && everyTarget ? "published" : row.status},
        posted_at = ${patch.state === "done" ? new Date() : row.postedAt},
        updated_at = now()
    WHERE id = ${row.id} AND workspace_id = ${row.workspaceId}
  `);
}

async function loadImages(row: Row): Promise<PostImage[]> {
  const media = parseStoredSocialPostMedia(row.media).filter(
    item => item.kind === "image" && IMAGE_TYPES.has(item.contentType),
  );
  const images: PostImage[] = [];
  for (const item of media.slice(0, MAX_POST_IMAGES)) {
    const stored = await readSocialPostMediaBytes(media, item.id);
    if (!stored) throw new Error(`An image of this post is missing (${item.filename ?? item.id})`);
    images.push({
      bytes: stored.bytes,
      contentType: stored.contentType,
      filename: stored.filename ?? `${item.id}.jpg`,
      alt: "",
    });
  }
  return images;
}

/** The post's video (one per post), when it has one. */
async function loadVideo(row: Row): Promise<PostVideo | null> {
  const media = parseStoredSocialPostMedia(row.media);
  const item = media.find(entry => entry.kind === "video");
  if (!item) return null;
  const stored = await readSocialPostMediaBytes(media, item.id);
  if (!stored) throw new Error(`The video of this post is missing (${item.filename ?? item.id})`);
  const contentType = sniffVideo(stored.bytes);
  if (!contentType) throw new Error("The video must be MP4 or MOV");
  return { bytes: stored.bytes, contentType, filename: item.filename ?? `${item.id}.mp4`, storageKey: item.storageKey };
}

async function publishTo(
  row: Row,
  platform: DirectPlatform,
  images: PostImage[],
  video: PostVideo | null,
): Promise<PublishResult> {
  const accountKind = row.accountKind === "business" ? "business" : "personal";
  const engagement = (row.engagement ?? {}) as Record<string, unknown>;
  const firstComment = typeof engagement.firstComment === "string" ? engagement.firstComment : null;
  try {
    const result =
      platform === "bluesky"
        ? await publishBlueskyPost(row.workspaceId, { accountKind, body: row.text, firstComment, images, video })
        : platform === "linkedin"
          ? await publishLinkedInPost(row.workspaceId, { accountKind, body: row.text, firstComment, images, video })
          : platform === "threads"
            ? await publishThreadsPost(row.workspaceId, { accountKind, body: row.text, firstComment, images, video })
          : platform === "dev-null"
            ? await publishDevnullPost(row.workspaceId, { accountKind, body: row.text, firstComment, images, video })
          : platform === "mastodon"
            ? await publishMastodonPost(row.workspaceId, { accountKind, body: row.text, firstComment, images, video })
          : await publishMetaPost(row.workspaceId, { platform, accountKind, body: row.text, firstComment, images, video });
    return { platform, ok: true, postId: result.posts[0]?.id ?? null, error: null };
  } catch (error) {
    return { platform, ok: false, postId: null, error: error instanceof Error ? error.message : String(error) };
  }
}

async function publishRow(row: Row): Promise<void> {
  const targets = row.targetPlatforms ?? [];
  const accountKind = row.accountKind === "business" ? "business" : "personal";
  // A post Zernio already scheduled keeps its LinkedIn there.
  const linkedInDirect =
    targets.includes("linkedin") &&
    !plannedPostScheduledOnZernio(row.engagement) &&
    (await hasDirectLinkedIn(row.workspaceId, accountKind));
  const direct = directTargets(targets, linkedInDirect);
  const previous = parseDirectPublish(row.engagement)?.results ?? [];
  const platforms = platformsToPublish(direct, previous);
  if (!platforms.length || !(await claim(row))) return;

  let results: PublishResult[];
  try {
    const video = await loadVideo(row);
    const images = video ? [] : await loadImages(row);
    results = [];
    for (const platform of platforms) results.push(await publishTo(row, platform, images, video));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results = platforms.map(platform => ({ platform, ok: false, postId: null, error: message }));
  }
  const merged = mergeResults(previous, results);
  const state = publishState(direct, merged);
  const everyTarget = targets.every(platform => (direct as readonly string[]).includes(platform));
  await finish(row, { state, finishedAt: new Date().toISOString(), results: merged }, everyTarget);
  appendOpsLog(
    state === "done" ? "info" : "error",
    `planned post ${row.id}: ${state}`,
    results.map(result => `${result.platform} ${result.ok ? "ok" : result.error}`).join("; "),
  );
}

/** One pass: publish every due post with a direct platform. */
export async function publishDuePlannedPosts(now = new Date()): Promise<number> {
  // Claims that never finished: say so instead of leaving them spinning.
  await db.execute(sql`
    UPDATE social_posts
    SET engagement = jsonb_set(engagement, '{directPublish,state}', '"failed"'::jsonb), updated_at = now()
    WHERE provider = ${LOCAL_PLANNED_PROVIDER}
      AND engagement->'directPublish'->>'state' = 'publishing'
      AND (engagement->'directPublish'->>'startedAt')::timestamptz < ${new Date(now.getTime() - STUCK_MS)}
  `);
  const rows = await db
    .select()
    .from(socialPosts)
    .where(
      and(
        eq(socialPosts.provider, LOCAL_PLANNED_PROVIDER),
        sql`${socialPosts.deletedAt} IS NULL`,
        sql`${socialPosts.scheduledAt} <= ${now}`,
        sql`${socialPosts.scheduledAt} >= ${new Date(now.getTime() - LATE_LIMIT_MS)}`,
        sql`${socialPosts.targetPlatforms} ?| array['bluesky','facebook','instagram','threads','mastodon','linkedin','dev-null']`,
        sql`(${socialPosts.engagement}->'directPublish' IS NULL OR ${socialPosts.engagement}->'directPublish'->>'state' = 'retry')`,
      ),
    )
    .limit(20);
  for (const row of rows) {
    try {
      await publishRow(row);
    } catch (error) {
      appendOpsLog("error", `planned post ${row.id} failed`, error instanceof Error ? error.message : String(error));
    }
  }
  return rows.length;
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Every minute. Turn off with SOCIAL_PLANNED_PUBLISH=0. */
export function startPlannedPostPublisher(intervalMs = 60_000): void {
  if (timer || process.env.SOCIAL_PLANNED_PUBLISH?.trim() === "0") return;
  const tick = () => {
    if (running) return;
    running = true;
    void publishDuePlannedPosts()
      .catch(error => {
        appendOpsLog("error", "planned post publisher tick failed", error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        running = false;
      });
  };
  tick();
  timer = setInterval(tick, intervalMs);
}

export function stopPlannedPostPublisher(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
