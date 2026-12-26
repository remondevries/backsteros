/** Network "Saved": posts (full copy), searches and accounts, replicated between cores. */
import { and, desc, eq, isNull } from "drizzle-orm";

import type { SocialFeedPost, SocialSaveInput, SocialSavedItem } from "@backsteros/contracts";

import { db } from "../db/index.js";
import { socialSavedItems } from "../db/schema.js";
import { discoverPosts, isDiscoverPlatform } from "./discover.js";

const MAX_ITEMS = 1000;
/** A saved search or account is checked at most this often (keeps platform rate limits safe). */
export const SAVED_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const MAX_CHECKS_PER_REFRESH = 25;

/** Same thing saved twice (or on both cores) lands on one row. */
export function savedItemId(input: SocialSaveInput): string {
  if (input.kind === "post") return `post:${input.post.id}`;
  if (input.kind === "search") return `search:${input.platform}:${input.accountKind}:${input.query.trim().toLowerCase()}`;
  return `account:${input.platform}:${input.handle.trim().replace(/^@/, "").toLowerCase()}`;
}

type Row = typeof socialSavedItems.$inferSelect;

export function toSavedItem(row: Pick<Row, "id" | "kind" | "platform" | "accountKind" | "data" | "createdAt">): SocialSavedItem {
  const data = (row.data ?? {}) as Record<string, unknown>;
  const kind = row.kind === "search" || row.kind === "account" ? row.kind : "post";
  return {
    id: row.id,
    kind,
    platform: row.platform,
    accountKind: row.accountKind === "business" ? "business" : "personal",
    post: kind === "post" ? ((data.post as SocialFeedPost | undefined) ?? null) : null,
    query: kind === "search" && typeof data.query === "string" ? data.query : null,
    account:
      kind === "account" && typeof data.handle === "string"
        ? {
            handle: data.handle,
            name: typeof data.name === "string" && data.name ? data.name : data.handle,
            avatarUrl: typeof data.avatarUrl === "string" ? data.avatarUrl : null,
          }
        : null,
    createdAt: row.createdAt.toISOString(),
    newCount: typeof data.newCount === "number" ? data.newCount : 0,
    lastSeenAt: typeof data.lastSeenAt === "string" ? data.lastSeenAt : null,
    checkedAt: typeof data.checkedAt === "string" ? data.checkedAt : null,
    checkError: typeof data.checkError === "string" ? data.checkError : null,
  };
}

/** Posts newer than `since` (ISO); nothing counts when there's no baseline yet. */
export function countNewPosts(posts: readonly { createdAt: string; own?: boolean }[], since: string | null): number {
  if (!since) return 0;
  const after = Date.parse(since);
  return posts.filter(post => !post.own && Date.parse(post.createdAt) > after).length;
}

/** The Explore query a saved search or account stands for. */
export function savedQuery(item: Pick<SocialSavedItem, "kind" | "query" | "account">): string | null {
  if (item.kind === "search") return item.query;
  if (item.kind === "account" && item.account) return `@${item.account.handle}`;
  return null;
}

async function writeData(workspaceId: string, id: string, data: Record<string, unknown>) {
  const [row] = await db
    .update(socialSavedItems)
    .set({ data, updatedAt: new Date() })
    .where(and(eq(socialSavedItems.workspaceId, workspaceId), eq(socialSavedItems.id, id)))
    .returning();
  return row ?? null;
}

/** Re-checks stale saved searches and accounts, then returns every saved item. */
export async function refreshSavedCounts(workspaceId: string, now = new Date()): Promise<SocialSavedItem[]> {
  const rows = await db
    .select()
    .from(socialSavedItems)
    .where(and(eq(socialSavedItems.workspaceId, workspaceId), isNull(socialSavedItems.deletedAt)))
    .orderBy(desc(socialSavedItems.createdAt))
    .limit(MAX_ITEMS);
  const stale = rows
    .filter(row => row.kind === "search" || row.kind === "account")
    .filter(row => {
      const checkedAt = (row.data as { checkedAt?: unknown } | null)?.checkedAt;
      return typeof checkedAt !== "string" || now.getTime() - Date.parse(checkedAt) >= SAVED_CHECK_INTERVAL_MS;
    })
    .slice(0, MAX_CHECKS_PER_REFRESH);
  const updated = new Map<string, Row>();
  // A few at a time: each one is a call to the platform.
  for (let index = 0; index < stale.length; index += 3) {
    await Promise.all(
      stale.slice(index, index + 3).map(async row => {
        const item = toSavedItem(row);
        const q = savedQuery(item);
        const data = { ...((row.data ?? {}) as Record<string, unknown>) };
        const since = item.lastSeenAt ?? item.createdAt;
        try {
          if (!q || !isDiscoverPlatform(row.platform)) throw new Error("This platform can't be checked");
          const result = await discoverPosts(workspaceId, { platform: row.platform, accountKind: item.accountKind, q });
          data.newCount = countNewPosts(result.posts, since);
          data.checkError = null;
        } catch (error) {
          data.checkError = error instanceof Error ? error.message.slice(0, 300) : "Check failed";
        }
        if (!data.lastSeenAt) data.lastSeenAt = since;
        data.checkedAt = now.toISOString();
        const written = await writeData(workspaceId, row.id, data);
        if (written) updated.set(row.id, written);
      }),
    );
  }
  return rows.map(row => toSavedItem(updated.get(row.id) ?? row));
}

/** Opened: everything up to now is seen. */
export async function markSavedSeen(workspaceId: string, id: string, now = new Date()): Promise<SocialSavedItem | null> {
  const [row] = await db
    .select()
    .from(socialSavedItems)
    .where(and(eq(socialSavedItems.workspaceId, workspaceId), eq(socialSavedItems.id, id), isNull(socialSavedItems.deletedAt)))
    .limit(1);
  if (!row) return null;
  const data = { ...((row.data ?? {}) as Record<string, unknown>), lastSeenAt: now.toISOString(), newCount: 0 };
  const written = await writeData(workspaceId, id, data);
  return written ? toSavedItem(written) : null;
}

export async function listSavedItems(workspaceId: string): Promise<SocialSavedItem[]> {
  const rows = await db
    .select()
    .from(socialSavedItems)
    .where(and(eq(socialSavedItems.workspaceId, workspaceId), isNull(socialSavedItems.deletedAt)))
    .orderBy(desc(socialSavedItems.createdAt))
    .limit(MAX_ITEMS);
  return rows.map(toSavedItem);
}

export async function saveItem(workspaceId: string, input: SocialSaveInput): Promise<SocialSavedItem> {
  const id = savedItemId(input);
  const platform = input.kind === "post" ? input.post.platform : input.platform;
  const data =
    input.kind === "post"
      ? { post: input.post }
      : input.kind === "search"
        ? { query: input.query.trim(), lastSeenAt: new Date().toISOString(), newCount: 0 }
        : {
            handle: input.handle.trim().replace(/^@/, ""),
            name: input.name?.trim() || null,
            avatarUrl: input.avatarUrl ?? null,
            lastSeenAt: new Date().toISOString(),
            newCount: 0,
          };
  const now = new Date();
  const [row] = await db
    .insert(socialSavedItems)
    .values({ workspaceId, id, kind: input.kind, platform, accountKind: input.accountKind, data, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: [socialSavedItems.workspaceId, socialSavedItems.id],
      set: { data, platform, accountKind: input.accountKind, deletedAt: null, createdAt: now, updatedAt: now },
    })
    .returning();
  return toSavedItem(row!);
}

/** Soft delete, so an unsave replicates to the peer core. */
export async function unsaveItem(workspaceId: string, id: string): Promise<void> {
  await db
    .update(socialSavedItems)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(socialSavedItems.workspaceId, workspaceId), eq(socialSavedItems.id, id)));
}
