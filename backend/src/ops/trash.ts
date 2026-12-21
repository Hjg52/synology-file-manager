import { fromRecycle, inRecycle, RECYCLE } from "../locks/locks.js";
import type { FileItem, FileStation } from "../synology/filestation.js";
import type { DsmSession } from "../synology/client.js";
import { AppError } from "../errors.js";

/**
 * Recently deleted: restoring from, and clearing out, DSM's Recycle Bin
 * (TD-039). Everything here runs with the caller's own DSM session.
 */

const PAGE = 1000;
const POLL_MS = 250;
/** Under Cloudflare's 100 s limit for one request. */
const TASK_MAX_MS = 80_000;
export const DAY_S = 86_400;

export const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/"));
export const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every item in a folder. */
export async function listAll(fs: FileStation, dsm: DsmSession, folderPath: string): Promise<FileItem[]> {
  const out: FileItem[] = [];
  for (;;) {
    const l = await fs.list(dsm, { folderPath, offset: out.length, limit: PAGE, sortBy: "name", sortDir: "asc" });
    out.push(...l.items);
    if (!l.items.length || out.length >= l.total) return out;
  }
}

/** Waits for a DSM task to end. Errors the task reports are thrown by `status`. */
async function finished(status: () => Promise<{ finished: boolean }>): Promise<void> {
  const until = Date.now() + TASK_MAX_MS;
  while (!(await status()).finished) {
    if (Date.now() > until) throw new AppError("BUSY", "The NAS is still working on it. Look again in a few minutes.");
    await sleep(POLL_MS);
  }
}

/** Errors that end the whole request, not just one item. */
export const isFatal = (e: unknown) => !(e instanceof AppError) || ["SESSION_EXPIRED", "UNAUTHENTICATED", "DSM_UNREACHABLE"].includes(e.code);

// --- Restore -------------------------------------------------------------------

export type RestoreResult =
  | { path: string; status: "restored" | "renamed"; to: string }
  | { path: string; status: "failed"; message: string };

/** "a.txt" -> "a (restored).txt", then "a (restored 2).txt", … */
export function restoredName(name: string, n: number, isDir: boolean): string {
  const dot = isDir ? -1 : name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const tag = n === 1 ? " (restored)" : ` (restored ${n})`;
  return stem.slice(0, 255 - tag.length - ext.length) + tag + ext;
}

/**
 * Moves items from the Recycle Bin back to where they were deleted from.
 * Missing folders are made again. Nothing is ever overwritten: a file whose
 * name is taken comes back as "name (restored)", and a folder that exists
 * again gets its deleted contents merged back in, by the same rules.
 */
export class Restorer {
  constructor(
    private readonly fs: FileStation,
    private readonly dsm: DsmSession,
    /** Refuses destinations the app may not write into (locked, busy, encrypted). */
    private readonly guardDest: (folder: string) => Promise<void>,
  ) {}

  async restore(paths: string[]): Promise<RestoreResult[]> {
    const groups = new Map<string, string[]>();
    for (const p of paths) {
      const dest = parentOf(fromRecycle(p));
      groups.set(dest, [...(groups.get(dest) ?? []), p]);
    }
    const out: RestoreResult[] = [];
    for (const [dest, group] of groups) {
      try {
        out.push(...(await this.group(dest, group)));
      } catch (e) {
        if (isFatal(e)) throw e;
        out.push(...group.map((path) => ({ path, status: "failed" as const, message: (e as AppError).message })));
      }
    }
    return out;
  }

  /** Items that all go back to the same folder. */
  private async group(dest: string, paths: string[]): Promise<RestoreResult[]> {
    await this.guardDest(dest);
    await this.ensureFolder(dest);
    const targets = paths.map(fromRecycle);
    const [there, sources] = [await this.fs.existing(this.dsm, targets), await this.fs.existing(this.dsm, paths)];
    const out: RestoreResult[] = [];
    const free: string[] = [];
    for (const [i, path] of paths.entries()) {
      const target = targets[i]!;
      const src = sources.get(path);
      const cur = there.get(target);
      try {
        if (!src) throw new AppError("NOT_FOUND", "It's no longer in Recently deleted.");
        if (!cur) free.push(path);
        else if (cur.isDir && src.isDir) out.push(await this.merge(path, target));
        else out.push(await this.asCopy(path, dest, src.isDir));
      } catch (e) {
        if (isFatal(e)) throw e;
        out.push({ path, status: "failed", message: (e as AppError).message });
      }
    }
    if (free.length) {
      await this.move(free, dest);
      out.push(...free.map((path) => ({ path, status: "restored" as const, to: fromRecycle(path) })));
    }
    return out;
  }

  private async merge(path: string, target: string): Promise<RestoreResult> {
    const children = (await listAll(this.fs, this.dsm, path)).map((c) => c.path);
    const results = children.length ? await this.group(target, children) : [];
    const failed = results.find((r) => r.status === "failed");
    if (failed) return { path, status: "failed", message: `Some of it couldn't be restored: ${failed.message}` };
    // Only the empty shell is left in the Recycle Bin. Look again before removing it.
    if (!(await listAll(this.fs, this.dsm, path)).length) await waitDelete(this.fs, this.dsm, [path]);
    return { path, status: results.some((r) => r.status === "renamed") ? "renamed" : "restored", to: target };
  }

  private async asCopy(path: string, dest: string, isDir: boolean): Promise<RestoreResult> {
    for (let n = 1; n <= 50; n++) {
      const name = restoredName(nameOf(path), n, isDir);
      const inBin = `${parentOf(path)}/${name}`;
      const to = `${dest}/${name}`;
      if ((await this.fs.existing(this.dsm, [inBin, to])).size) continue;
      await this.fs.rename(this.dsm, path, name);
      try {
        await this.move([inBin], dest);
      } catch (e) {
        // Leave the bin as it was, so the item still shows where it came from.
        if ((e as AppError).code !== "BUSY") await this.fs.rename(this.dsm, inBin, nameOf(path)).catch(() => undefined);
        throw e;
      }
      return { path, status: "renamed", to };
    }
    throw new AppError("CONFLICT", "Too many restored copies with that name already exist.");
  }

  /** Makes the folder again (and any parents) if it was deleted too. */
  private async ensureFolder(folder: string): Promise<void> {
    const segs = folder.split("/").slice(1);
    // The shared folder itself always exists.
    const chain = segs.slice(1).map((_, i) => "/" + segs.slice(0, i + 2).join("/"));
    if (!chain.length) return;
    const have = await this.fs.existing(this.dsm, chain);
    for (const p of chain) {
      const cur = have.get(p);
      if (cur && !cur.isDir) throw new AppError("CONFLICT", "A file now has the name of the folder it was in.");
      if (!cur) await this.fs.createFolder(this.dsm, parentOf(p), nameOf(p));
    }
  }

  private async move(paths: string[], dest: string): Promise<void> {
    const task = await this.fs.copyMoveStart(this.dsm, paths, dest, true, false);
    // Within one shared folder a move is a rename, so this is quick.
    await finished(() => this.fs.copyMoveStatus(this.dsm, task));
  }
}

async function waitDelete(fs: FileStation, dsm: DsmSession, paths: string[]): Promise<void> {
  const task = await fs.deleteStart(dsm, paths);
  await finished(() => fs.deleteStatus(dsm, task));
}

// --- Auto-empty ------------------------------------------------------------------

export interface Expired {
  path: string;
  /** Files in it (1 for a file). */
  files: number;
  bytes: number;
}

/**
 * Finds what has been in one Recycle Bin for longer than the cutoff.
 *
 * DSM doesn't record when an item was deleted, and its modified time is that
 * of the original file. The change time (ctime) is what moves when an item is
 * put in the bin. A folder deleted whole gets a new ctime while its contents
 * keep old ones, so an item only counts when it AND every folder above it (in
 * the bin) are old; a folder is only taken whole when everything inside
 * counts. Anything unclear (no ctime, a listing error, over the limit, `skip`)
 * is kept, and so is every folder above it.
 */
export class ExpiredFinder {
  private seen = 0;
  /** True when the search stopped early; the rest waits for the next run. */
  capped = false;

  constructor(
    private readonly fs: FileStation,
    private readonly dsm: DsmSession,
    private readonly cutoff: number,
    private readonly skip: (path: string) => Promise<boolean>,
    private readonly limits: { items: number; until: number },
  ) {}

  /** Yields top-level items of the bin one by one, so each is deleted right after it was checked. */
  async *inShare(share: string): AsyncGenerator<Expired[]> {
    let top: FileItem[];
    try {
      top = await listAll(this.fs, this.dsm, `${share}/${RECYCLE}`);
    } catch (e) {
      if (isFatal(e)) throw e;
      return; // No Recycle Bin here, or not for this user.
    }
    for (const item of top) {
      if (item.name.toLowerCase() === "desktop.ini") continue; // DSM's own
      const r = await this.check(item);
      if (r.found.length) yield r.found;
      if (this.capped) return;
    }
  }

  private async check(item: FileItem): Promise<{ whole: boolean; found: Expired[] }> {
    const keep = { whole: false, found: [] };
    if (++this.seen > this.limits.items || Date.now() > this.limits.until) this.capped = true;
    if (this.capped || !inRecycle(item.path)) return keep;
    if (!item.changedAt || item.changedAt > this.cutoff || (await this.skip(item.path))) return keep;
    if (!item.isDir) return { whole: true, found: [{ path: item.path, files: 1, bytes: item.size ?? 0 }] };
    let children: FileItem[];
    try {
      children = await listAll(this.fs, this.dsm, item.path);
    } catch (e) {
      if (isFatal(e)) throw e;
      return keep;
    }
    const found: Expired[] = [];
    let whole = true;
    for (const c of children) {
      const r = await this.check(c);
      whole &&= r.whole;
      found.push(...r.found);
    }
    if (!whole) return { whole, found };
    return { whole, found: [{ path: item.path, files: found.reduce((n, f) => n + f.files, 0), bytes: found.reduce((n, f) => n + f.bytes, 0) }] };
  }
}

/** Deletes for good; if DSM refuses a group, tries its items one by one. Returns how many files went. */
export async function purge(fs: FileStation, dsm: DsmSession, items: Expired[]): Promise<number> {
  let files = 0;
  const attempt = async (list: Expired[]) => {
    try {
      // Belt and braces: nothing outside a Recycle Bin can ever be deleted here.
      if (list.some((i) => !inRecycle(i.path))) throw new AppError("INVALID_PATH", "Not in the Recycle Bin.");
      await waitDelete(fs, dsm, list.map((i) => i.path));
      files += list.reduce((n, i) => n + i.files, 0);
      return true;
    } catch (e) {
      if (isFatal(e)) throw e;
      return false;
    }
  };
  for (let i = 0; i < items.length; i += 100) {
    const batch = items.slice(i, i + 100);
    if (!(await attempt(batch)) && batch.length > 1) for (const one of batch) await attempt([one]);
  }
  return files;
}
