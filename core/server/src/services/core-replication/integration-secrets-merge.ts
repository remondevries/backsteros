/**
 * Column-level merge for `workspace_integration_secrets`.
 *
 * All connections of a workspace live in one row that both cores write. With
 * whole-row last-writer-wins, refreshing one token on a core with an older copy
 * erased connections saved on the other. A database trigger stamps when each
 * column changed (`column_changed_at`); the newest value wins per column.
 */

export type SecretsRow = Record<string, unknown>;

const NOT_MERGED = new Set(["workspace_id", "updated_at", "column_changed_at"]);

function stampsOf(row: SecretsRow): Record<string, number> {
  const raw =
    typeof row.column_changed_at === "string"
      ? (JSON.parse(row.column_changed_at) as unknown)
      : row.column_changed_at;
  return raw && typeof raw === "object" ? (raw as Record<string, number>) : {};
}

const timeOf = (row: SecretsRow) =>
  new Date(String(row.updated_at)).getTime() || 0;

/**
 * Columns to write locally, or null when the peer has nothing newer. When this
 * core keeps a value the peer lacks, `updated_at` moves past the peer's so the
 * merged row travels back.
 */
export function mergeIntegrationSecretsRow(
  local: SecretsRow,
  incoming: SecretsRow,
): SecretsRow | null {
  const localStamps = stampsOf(local);
  const incomingStamps = stampsOf(incoming);
  const incomingIsNewer = timeOf(incoming) > timeOf(local);
  const patch: SecretsRow = {};
  const stamps = { ...localStamps };
  let peerIsMissingOurs = false;

  for (const [column, value] of Object.entries(incoming)) {
    if (NOT_MERGED.has(column) || !(column in local)) continue;
    const ours = localStamps[column] ?? 0;
    const theirs = incomingStamps[column] ?? 0;
    // Values from before stamping carry no time: fall back to the row's.
    const takeTheirs = ours === theirs ? incomingIsNewer : theirs > ours;
    const same = JSON.stringify(value) === JSON.stringify(local[column]);
    if (takeTheirs) {
      if (!same) patch[column] = value;
      if (theirs > ours) stamps[column] = theirs;
    } else if (!same) {
      peerIsMissingOurs = true;
    }
  }

  if (Object.keys(patch).length === 0 && !incomingIsNewer) return null;
  const newest = Math.max(timeOf(local), timeOf(incoming));
  return {
    ...patch,
    column_changed_at: stamps,
    updated_at: new Date(peerIsMissingOurs ? newest + 1 : newest).toISOString(),
  };
}
