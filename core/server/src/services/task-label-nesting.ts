/** True when placing `selfId` under `parentId` would create a cycle. */
export function wouldTaskLabelParentCycle(
  selfId: string,
  parentId: string,
  parentById: ReadonlyMap<string, string | null | undefined>,
): boolean {
  if (selfId === parentId) return true;
  let cursor: string | null | undefined = parentId;
  const seen = new Set<string>([selfId]);
  while (cursor) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = parentById.get(cursor) ?? null;
  }
  return false;
}
