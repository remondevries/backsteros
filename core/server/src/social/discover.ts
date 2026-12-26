/** Explore search on any platform: one entry point for the route and for Saved's "new" counts. */
import type { SocialDiscoverPostsList } from "@backsteros/contracts";

import { listBlueskyDiscoverPosts } from "./providers/bluesky/index.js";
import { listDevnullDiscoverPosts } from "./providers/devnull/index.js";
import { listMastodonDiscoverPosts } from "./providers/mastodon/index.js";
import { metaService } from "./providers/meta/index.js";
import { listThreadsDiscoverPosts } from "./providers/threads/index.js";

export type DiscoverPlatform = "bluesky" | "mastodon" | "dev-null" | "instagram" | "threads";
type Query = { platform: DiscoverPlatform; accountKind: "personal" | "business"; q?: string; cursor?: string };

export function discoverPosts(workspaceId: string, query: Query): Promise<SocialDiscoverPostsList> {
  const { platform, ...rest } = query;
  if (platform === "mastodon") return listMastodonDiscoverPosts(workspaceId, rest);
  if (platform === "dev-null") return listDevnullDiscoverPosts(workspaceId, rest);
  if (platform === "instagram") return metaService.listInstagramDiscoverPosts(workspaceId, rest);
  if (platform === "threads") return listThreadsDiscoverPosts(workspaceId, rest);
  return listBlueskyDiscoverPosts(workspaceId, rest);
}

export const isDiscoverPlatform = (value: string): value is DiscoverPlatform =>
  value === "bluesky" || value === "mastodon" || value === "dev-null" || value === "instagram" || value === "threads";
