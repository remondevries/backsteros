/**
 * Meta webhooks: Instagram @mentions. Meta doesn't let apps list mentions, it
 * sends each one here as it happens. We keep the latest ones per account so
 * Notifications can show them and Firm can reply.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";

import type { SocialNotification } from "@backsteros/contracts";

import { db } from "../../../db/index.js";
import { socialProviderCredentials } from "../../../db/schema.js";
import { MetaApiError, metaGraph } from "./client.js";
import { INSTAGRAM_PROVIDER, META_APP_PROVIDER, metaTargetFor, type AccountKind } from "./store.js";

export const META_WEBHOOK_PATH = "/api/v1/webhooks/social/meta";
const MENTIONS_PROVIDER = "instagram-mentions";
const MAX_MENTIONS = 100;
const UNREAD_WINDOW_MS = 24 * 60 * 60 * 1000;

export type StoredMention = {
  /** `${mediaId}:${commentId ?? "-"}` */
  id: string;
  mediaId: string;
  commentId: string | null;
  username: string | null;
  text: string;
  permalink: string | null;
  createdAt: string;
};

/** Cloud core's public door; Meta can only reach a public HTTPS address. */
const AGENTS_DOOR_ORIGIN = "https://agent.backsteros.com";

/** First public HTTPS origin configured, else the agents door (same URL on local and cloud core). */
export function metaWebhookBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.BACKSTEROS_PUBLIC_API_URL,
    env.CORE_PUBLIC_URL,
    env.AGENT_DOOR_PUBLIC_URL,
    env.AGENTS_PUBLIC_URL,
    env.PUBLIC_API_URL,
  ];
  for (const raw of candidates) {
    try {
      const url = new URL(raw?.trim() ?? "");
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname.endsWith(".local");
      if (url.protocol === "https:" && !local) return url.origin;
    } catch {
      // not a URL; try the next one
    }
  }
  return AGENTS_DOOR_ORIGIN;
}

export function metaWebhookUrl(): string {
  return `${metaWebhookBaseUrl()}${META_WEBHOOK_PATH}`;
}

/** The verify token Meta's dashboard asks for, derived from the app secret (no extra secret to store). */
export function metaWebhookVerifyToken(appSecret: string): string {
  return createHmac("sha256", appSecret).update("firm-meta-webhook").digest("hex").slice(0, 32);
}

async function appSecrets(): Promise<Array<{ workspaceId: string; secret: string }>> {
  const rows = await db
    .select({ workspaceId: socialProviderCredentials.workspaceId, secret: socialProviderCredentials.secret })
    .from(socialProviderCredentials)
    .where(and(eq(socialProviderCredentials.provider, META_APP_PROVIDER), eq(socialProviderCredentials.accountKind, "app"), isNull(socialProviderCredentials.deletedAt)));
  return rows.filter(row => row.secret);
}

const same = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** GET handshake: echo the challenge when the verify token is one of ours. */
export async function verifyMetaWebhook(query: { mode?: string; token?: string; challenge?: string }): Promise<string | null> {
  if (query.mode !== "subscribe" || !query.token || !query.challenge) return null;
  for (const app of await appSecrets()) {
    if (same(metaWebhookVerifyToken(app.secret), query.token)) return query.challenge;
  }
  return null;
}

/** Which workspace's app signed this delivery (X-Hub-Signature-256), or null. */
export async function metaWebhookWorkspace(rawBody: string, signature: string | undefined): Promise<string | null> {
  if (!signature?.startsWith("sha256=")) return null;
  for (const app of await appSecrets()) {
    const expected = `sha256=${createHmac("sha256", app.secret).update(rawBody).digest("hex")}`;
    if (same(expected, signature)) return app.workspaceId;
  }
  return null;
}

type Delivery = {
  object?: string;
  entry?: Array<{ id?: string; changes?: Array<{ field?: string; value?: { media_id?: string; comment_id?: string } }> }>;
};

export function mentionsIn(delivery: Delivery): Array<{ igUserId: string; mediaId: string; commentId: string | null }> {
  if (delivery.object !== "instagram") return [];
  return (delivery.entry ?? []).flatMap(entry =>
    (entry.changes ?? []).flatMap(change =>
      change.field === "mentions" && entry.id && change.value?.media_id && /^\d+$/.test(change.value.media_id)
        ? [{ igUserId: entry.id, mediaId: change.value.media_id, commentId: change.value.comment_id && /^\d+$/.test(change.value.comment_id) ? change.value.comment_id : null }]
        : [],
    ),
  );
}

async function kindFor(workspaceId: string, igUserId: string): Promise<AccountKind | null> {
  const [row] = await db
    .select({ accountKind: socialProviderCredentials.accountKind })
    .from(socialProviderCredentials)
    .where(
      and(
        eq(socialProviderCredentials.workspaceId, workspaceId),
        eq(socialProviderCredentials.provider, INSTAGRAM_PROVIDER),
        eq(socialProviderCredentials.identifier, igUserId),
        isNull(socialProviderCredentials.deletedAt),
      ),
    )
    .limit(1);
  return row?.accountKind === "business" ? "business" : row?.accountKind === "personal" ? "personal" : null;
}

async function mentionsRow(workspaceId: string, accountKind: AccountKind) {
  const [row] = await db
    .select()
    .from(socialProviderCredentials)
    .where(
      and(
        eq(socialProviderCredentials.workspaceId, workspaceId),
        eq(socialProviderCredentials.provider, MENTIONS_PROVIDER),
        eq(socialProviderCredentials.accountKind, accountKind),
        isNull(socialProviderCredentials.deletedAt),
      ),
    )
    .limit(1);
  return ((row?.session as { mentions?: StoredMention[] } | null)?.mentions ?? []) as StoredMention[];
}

export async function storedMentions(workspaceId: string, accountKind: AccountKind) {
  return mentionsRow(workspaceId, accountKind);
}

/** Looks up one delivered mention and keeps it. */
export async function recordMention(workspaceId: string, mention: { igUserId: string; mediaId: string; commentId: string | null }) {
  const accountKind = await kindFor(workspaceId, mention.igUserId);
  if (!accountKind) return;
  const target = await metaTargetFor(workspaceId, "instagram", accountKind);
  let stored: StoredMention;
  if (mention.commentId) {
    const body = await metaGraph.get<{ mentioned_comment?: { id: string; text?: string; timestamp?: string; media?: { permalink?: string; username?: string } } }>(
      target.objectId,
      { fields: `mentioned_comment.comment_id(${mention.commentId}){id,text,timestamp,media{permalink,username}}` },
      target.auth,
    );
    const comment = body.mentioned_comment;
    stored = {
      id: `${mention.mediaId}:${mention.commentId}`,
      mediaId: mention.mediaId,
      commentId: mention.commentId,
      username: null,
      text: comment?.text ?? "",
      permalink: comment?.media?.permalink ?? null,
      createdAt: comment?.timestamp ?? new Date().toISOString(),
    };
  } else {
    const body = await metaGraph.get<{ mentioned_media?: { id: string; caption?: string; timestamp?: string; username?: string; permalink?: string } }>(
      target.objectId,
      { fields: `mentioned_media.media_id(${mention.mediaId}){id,caption,timestamp,username,permalink}` },
      target.auth,
    );
    const media = body.mentioned_media;
    stored = {
      id: `${mention.mediaId}:-`,
      mediaId: mention.mediaId,
      commentId: null,
      username: media?.username ?? null,
      text: media?.caption ?? "",
      permalink: media?.permalink ?? null,
      createdAt: media?.timestamp ?? new Date().toISOString(),
    };
  }
  const mentions = [stored, ...(await mentionsRow(workspaceId, accountKind)).filter(item => item.id !== stored.id)].slice(0, MAX_MENTIONS);
  await db
    .insert(socialProviderCredentials)
    .values({ workspaceId, provider: MENTIONS_PROVIDER, accountKind, identifier: "mentions", secret: "mentions", session: { mentions } })
    .onConflictDoUpdate({
      target: [socialProviderCredentials.workspaceId, socialProviderCredentials.provider, socialProviderCredentials.accountKind],
      set: { session: { mentions }, deletedAt: null, updatedAt: new Date() },
    });
}

export const mentionNotificationId = (id: string) => `instagram:mention:${id}`;

export function mentionNotifications(mentions: readonly StoredMention[], now: Date): SocialNotification[] {
  return mentions.map(mention => ({
    id: mentionNotificationId(mention.id),
    reason: "mention" as const,
    authorName: mention.username ?? "Someone",
    authorHandle: mention.username ?? "instagram",
    authorAvatarUrl: null,
    body: mention.text || null,
    postId: null,
    permalink: mention.permalink,
    replyable: true,
    createdAt: mention.createdAt,
    read: now.getTime() - Date.parse(mention.createdAt) > UNREAD_WINDOW_MS,
  }));
}

/** Reply to a mention: under the caption, or in the comment's thread. */
export async function replyToMention(workspaceId: string, input: { accountKind: AccountKind; notificationId: string; text: string }) {
  const match = /^instagram:mention:(\d+):(\d+|-)$/.exec(input.notificationId);
  if (!match) throw new MetaApiError(400, "Not an Instagram mention", "bad_request");
  const target = await metaTargetFor(workspaceId, "instagram", input.accountKind);
  const [, mediaId, commentId] = match;
  const sent = await metaGraph.post<{ id: string }>(
    `${target.objectId}/mentions`,
    { media_id: mediaId, ...(commentId !== "-" ? { comment_id: commentId } : {}), message: input.text },
    target.auth,
  );
  return { id: sent.id };
}

/** Subscribes each connected Page to the app, which Instagram webhooks need. */
export async function subscribeMetaWebhooks(workspaceId: string) {
  const pages = new Map<string, { pageId: string; auth: { token: string; appSecret?: string | null } }>();
  for (const kind of ["personal", "business"] as const) {
    for (const platform of ["facebook", "instagram"] as const) {
      const target = await metaTargetFor(workspaceId, platform, kind).catch(() => null);
      if (target) pages.set(target.pageId, { pageId: target.pageId, auth: target.auth });
    }
  }
  if (!pages.size) throw new MetaApiError(400, "Connect Facebook or Instagram first", "not_connected");
  for (const page of pages.values()) {
    await metaGraph.post(`${page.pageId}/subscribed_apps`, { subscribed_fields: "feed" }, page.auth);
  }
  return { subscribed: pages.size };
}
