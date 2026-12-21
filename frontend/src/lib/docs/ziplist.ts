import type { ZipEntry } from "./zip";

export interface ZipRow {
  /** Folder prefix, or the entry's position for files (zips may hold a name twice). */
  key: string;
  name: string;
  isDir: boolean;
  size: number;
  /** Files inside, for folders. */
  files: number;
  modified: Date | null;
  encrypted: boolean;
}

/** Invisible direction marks can make "exe.jpg" out of "gpj.exe"; show names without them. */
const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

/** One folder of a zip's flat list, folders first. Folders may be implied by the files in them. */
export function listFolder(entries: ZipEntry[], folder: string): ZipRow[] {
  const dirs = new Map<string, ZipRow>();
  const files: ZipRow[] = [];
  entries.forEach((e, i) => {
    if (!e.name.startsWith(folder) || e.name === folder) return;
    const rest = e.name.slice(folder.length);
    const slash = rest.indexOf("/");
    if (slash < 0) {
      files.push({ key: String(i), name: plain(rest), isDir: false, size: e.size, files: 0, modified: e.modified, encrypted: e.encrypted });
      return;
    }
    const key = folder + rest.slice(0, slash + 1);
    let d = dirs.get(key);
    if (!d) dirs.set(key, (d = { key, name: plain(rest.slice(0, slash)) || "/", isDir: true, size: 0, files: 0, modified: null, encrypted: false }));
    if (!e.isDir) d.files++;
  });
  const byName = (a: ZipRow, b: ZipRow) => a.name.localeCompare(b.name, undefined, { numeric: true });
  return [...[...dirs.values()].sort(byName), ...files.sort(byName)];
}
