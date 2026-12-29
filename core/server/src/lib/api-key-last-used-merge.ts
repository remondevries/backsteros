/**
 * Each core only records the API key use it sees itself. Local-core overlays
 * cloud's times when listing, so a key used only on cloud isn't "never used".
 */
type LastUsed = { lastUsedAt: string | null; lastUsedAddress?: string | null };

/** `{ lastUsed: [{ id, lastUsedAt, lastUsedAddress }] }`; bad rows are dropped. */
export function parseCloudLastUsed(body: unknown): Map<string, LastUsed> {
  const rows = (body as { lastUsed?: unknown } | null)?.lastUsed;
  const byId = new Map<string, LastUsed>();
  if (!Array.isArray(rows)) return byId;
  for (const row of rows as Array<Record<string, unknown> | null>) {
    if (typeof row?.id !== "string" || typeof row.lastUsedAt !== "string") continue;
    if (Number.isNaN(Date.parse(row.lastUsedAt))) continue;
    byId.set(row.id, {
      lastUsedAt: new Date(row.lastUsedAt).toISOString(),
      lastUsedAddress:
        typeof row.lastUsedAddress === "string" ? row.lastUsedAddress : null,
    });
  }
  return byId;
}

/** Keep whichever use is newer, with the address that goes with it. */
export function mergeLastUsed<T extends LastUsed & { id: string }>(
  keys: T[],
  cloud: ReadonlyMap<string, LastUsed>,
): T[] {
  return keys.map((key) => {
    const other = cloud.get(key.id);
    if (!other?.lastUsedAt) return key;
    if (key.lastUsedAt && Date.parse(key.lastUsedAt) >= Date.parse(other.lastUsedAt)) {
      return key;
    }
    return { ...key, ...other };
  });
}
