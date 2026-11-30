import { eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { workspaces } from "../db/schema.js";

/** True when `userId` is the workspace's `owner_user_id`. */
export async function isWorkspaceOwnerUserId(
  workspaceId: string,
  userId: string | null | undefined,
): Promise<boolean> {
  const id = userId?.trim() || "";
  if (!id) return false;
  const [row] = await db
    .select({ ownerUserId: workspaces.ownerUserId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return Boolean(row?.ownerUserId && row.ownerUserId === id);
}
