import type { DuplicateGroup, FileItem } from "../api/client";

/** Files deleted per request: keeps each request small and each step cancellable. */
export const DELETE_BATCH = 100;

/** The copy "Select extra copies" keeps: the oldest, then the one nearest the top folder. */
export function copyToKeep(files: FileItem[]): FileItem {
  const depth = (f: FileItem) => f.path.split("/").length;
  return [...files].sort((a, b) => (a.modifiedAt ?? Infinity) - (b.modifiedAt ?? Infinity) || depth(a) - depth(b) || a.path.length - b.path.length || a.path.localeCompare(b.path))[0]!;
}

/** Selects or clears one file. The last unselected copy in a group can't be selected. */
export function toggle(selected: ReadonlySet<string>, group: DuplicateGroup, path: string): Set<string> {
  const next = new Set(selected);
  if (next.delete(path)) return next;
  if (group.files.filter((f) => !next.has(f.path)).length > 1) next.add(path);
  return next;
}

/** Everything but one copy in each group. */
export function extraCopies(groups: DuplicateGroup[]): Set<string> {
  return new Set(groups.flatMap((g) => g.files.filter((f) => f !== copyToKeep(g.files)).map((f) => f.path)));
}

/** Drops deleted files, and groups that no longer have a duplicate. */
export function without(groups: DuplicateGroup[], removed: ReadonlySet<string>): DuplicateGroup[] {
  if (!removed.size) return groups;
  return groups.map((g) => ({ ...g, files: g.files.filter((f) => !removed.has(f.path)) })).filter((g) => g.files.length > 1);
}

export function batches<T>(list: T[], size = DELETE_BATCH): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}
