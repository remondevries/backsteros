/** Network "Saved": posts (full copy), searches and accounts, replicated between cores. */
import { and, desc, eq, isNull } from "drizzle-orm";

import type { SocialFeedPost, SocialSaveInput, SocialSavedItem } from "@backsteros/contracts";

import { db } from "../db/index.js";
import { socialSavedItems } from "../db/schema.js";

const MAX_ITEMS = 1000;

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
  };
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
        ? { query: input.query.trim() }
        : { handle: input.handle.trim().replace(/^@/, ""), name: input.name?.trim() || null, avatarUrl: input.avatarUrl ?? null };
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
