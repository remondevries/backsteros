export type TaskLabelDropdownSource = {
  id: string;
  name: string;
  color: string | null;
  isGroup: boolean;
  parentId: string | null;
};

export type OrderedTaskLabel = {
  id: string;
  name: string;
  color: string | null;
  /** Ancestor path (`Work / Client`). Null for root labels. */
  group: string | null;
};

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name);
}

function ancestorPathFor(
  parentId: string | null,
  byId: Map<string, TaskLabelDropdownSource>,
): string | null {
  if (!parentId) return null;
  const parts: string[] = [];
  let cursor: TaskLabelDropdownSource | undefined = byId.get(parentId);
  const seen = new Set<string>();
  while (cursor) {
    if (seen.has(cursor.id)) break;
    seen.add(cursor.id);
    parts.unshift(cursor.name);
    if (!cursor.parentId) break;
    cursor = byId.get(cursor.parentId);
  }
  return parts.length > 0 ? parts.join(" / ") : null;
}

/**
 * Selectable labels for the property dropdown.
 * Every label is an option (parents and children). Nested labels cluster under
 * their ancestor path so the menu can draw a separator.
 */
export function orderTaskLabelsForDropdown(
  labels: readonly TaskLabelDropdownSource[],
): OrderedTaskLabel[] {
  const byId = new Map(labels.map((label) => [label.id, label]));

  const ordered = labels.map((label) => ({
    id: label.id,
    name: label.name,
    color: label.color,
    group: ancestorPathFor(label.parentId, byId),
  }));

  ordered.sort((a, b) => {
    if (a.group === b.group) return byName(a, b);
    if (a.group == null) return -1;
    if (b.group == null) return 1;
    const byGroup = a.group.localeCompare(b.group);
    return byGroup !== 0 ? byGroup : byName(a, b);
  });

  return ordered;
}
