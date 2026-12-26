import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { db } from "../../db/index.js";
import { socialProviderCredentials } from "../../db/schema.js";

/**
 * Account row id → bundle for direct providers (Bluesky, Facebook, Instagram),
 * from their stored credentials. Zernio accounts infer the bundle elsewhere.
 */
export async function directAccountKinds(workspaceId: string): Promise<Map<string, "personal" | "business">> {
  const rows = await db
    .select({
      socialAccountId: socialProviderCredentials.socialAccountId,
      accountKind: socialProviderCredentials.accountKind,
    })
    .from(socialProviderCredentials)
    .where(
      and(
        eq(socialProviderCredentials.workspaceId, workspaceId),
        isNotNull(socialProviderCredentials.socialAccountId),
        isNull(socialProviderCredentials.deletedAt),
      ),
    );
  const map = new Map<string, "personal" | "business">();
  for (const row of rows) {
    if (!row.socialAccountId) continue;
    if (row.accountKind === "personal" || row.accountKind === "business") {
      map.set(row.socialAccountId, row.accountKind);
    }
  }
  return map;
}
