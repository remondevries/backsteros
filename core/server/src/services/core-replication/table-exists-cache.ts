/** How long a "table exists" answer may be reused. */
export const TABLE_EXISTS_TTL_MS = 60_000;

/**
 * Remember which tables exist, so replication does not query
 * information_schema for every table on every request and applied row.
 *
 * Only "exists" is remembered: a missing table is looked up again each time, so
 * a table added by a migration is picked up right away. The TTL bounds how long
 * a dropped table can still look live.
 */
export function createTableExistsCache(
  lookup: (tableName: string) => Promise<boolean>,
  { ttlMs = TABLE_EXISTS_TTL_MS, now = Date.now }: {
    ttlMs?: number;
    now?: () => number;
  } = {},
): (tableName: string) => Promise<boolean> {
  const expiresAt = new Map<string, number>();

  return async (tableName) => {
    const expiry = expiresAt.get(tableName);
    if (expiry !== undefined && now() < expiry) return true;

    const exists = await lookup(tableName);
    if (exists) expiresAt.set(tableName, now() + ttlMs);
    else expiresAt.delete(tableName);
    return exists;
  };
}
