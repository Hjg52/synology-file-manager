import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import { AppError } from "../errors.js";
import { safeErr, type DsmSession } from "../synology/client.js";
import type { FileItem, FileStation } from "../synology/filestation.js";

/**
 * Duplicate finder (TD-040). Read-only: it lists a folder with DSM's Search,
 * puts files of the same size together, and asks DSM for the MD5 of only
 * those (SYNO.FileStation.MD5: the NAS reads the file, nothing is downloaded).
 * Everything runs with the caller's own DSM session. Deleting is a separate
 * step through the normal delete route, after `check` below.
 *
 * Results are held in memory only, for the app session that started the scan.
 */

/** Says whether a path may be looked at and shown right now (locks, encrypted folders, Recycle Bin). */
export type Visible = (path: string) => boolean;

export interface DupFile {
  path: string;
  size: number;
  modifiedAt?: number;
}

export type ScanState = "listing" | "comparing" | "done" | "error";

export interface ScanStatus {
  state: ScanState;
  /** Files looked at so far. Never includes files that were left out. */
  files: number;
  /** Bytes the NAS has read, and has to read, to compare same-size files. */
  comparedBytes: number;
  compareBytes: number;
  /** Position of the next group to be found; more groups to load when it grows. */
  found: number;
  /** Groups that can be shown, the extra copies in them, and the space those take. */
  groups: number;
  copies: number;
  wasted: number;
  /** Files that couldn't be compared (no permission, gone, changed). */
  skipped: number;
  /** The folder has more files than one check handles; the biggest were checked. */
  partial: boolean;
  error?: { code: string; message: string };
}

interface Scan {
  id: string;
  owner: string;
  username: string;
  dsm: DsmSession;
  visible: () => Promise<Visible>;
  state: ScanState;
  stopped: boolean;
  seenAt: number;
  files: number;
  comparedBytes: number;
  compareBytes: number;
  skipped: number;
  partial: boolean;
  groups: DupFile[][];
  error?: { code: string; message: string };
}

const PAGE = 1000;
/** Files held in memory at once (about 40 MB; the container has 384 MB). */
const MAX_FILES = 150_000;
/** Checks running at once on the whole NAS (DS223: two disks, 2 GB RAM). */
const MAX_RUNNING = 3;
/** Files this big are read one at a time: two at once makes the disks seek. */
const LARGE = 64 * 1024 * 1024;
const SMALL_AT_ONCE = 3;
/** Give up after this many files in a row can't be compared. */
const MAX_FAILS_IN_A_ROW = 20;
/** Results nobody has looked at for this long are forgotten. A running check ends with its session. */
const KEEP_FINISHED_MS = 30 * 60_000;

/** Errors that concern one file; anything else ends the check. */
const FILE_ERRORS = new Set(["NOT_FOUND", "FORBIDDEN", "INVALID_PATH", "DSM_ERROR"]);

class Stopped extends Error {}

export class DuplicateScans {
  private readonly scans = new Map<string, Scan>();
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly files: FileStation,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
    private readonly opts: { pollMs?: number; maxFiles?: number } = {},
  ) {}

  /** Starts a check. A session has one at a time: starting again replaces the last one. */
  start(who: { owner: string; username: string; dsm: DsmSession }, path: string, visible: () => Promise<Visible>): string {
    this.dropOwner(who.owner);
    const running = [...this.scans.values()].filter((s) => s.state === "listing" || s.state === "comparing").length;
    if (running >= MAX_RUNNING) throw new AppError("BUSY", "The NAS is busy with other work. Try again in a few minutes.");
    const scan: Scan = {
      ...who,
      id: randomBytes(16).toString("base64url"),
      visible,
      state: "listing",
      stopped: false,
      seenAt: this.now(),
      files: 0,
      comparedBytes: 0,
      compareBytes: 0,
      skipped: 0,
      partial: false,
      groups: [],
    };
    this.scans.set(scan.id, scan);
    const p = this.run(scan, path)
      .then(() => void ((scan.state = "done"), (scan.seenAt = this.now())))
      .catch((err: unknown) => {
        if (err instanceof Stopped || scan.stopped) return;
        scan.state = "error";
        scan.error = err instanceof AppError ? { code: err.code, message: err.message } : { code: "INTERNAL", message: "The check stopped unexpectedly. Try again." };
        // No path here: the log must not say which folder was checked.
        this.log.warn({ op: "duplicates", err: safeErr(err) }, "duplicate check failed");
      })
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
    return scan.id;
  }

  async status(id: string, owner: string): Promise<ScanStatus> {
    const s = this.get(id, owner);
    const visible = await s.visible();
    let groups = 0;
    let copies = 0;
    let wasted = 0;
    for (const g of s.groups) {
      const n = g.filter((f) => visible(f.path)).length;
      if (n < 2) continue;
      groups++;
      copies += n - 1;
      wasted += (n - 1) * g[0]!.size;
    }
    return {
      state: s.state,
      files: s.files,
      comparedBytes: s.comparedBytes,
      compareBytes: s.compareBytes,
      found: s.groups.length,
      groups,
      copies,
      wasted,
      skipped: s.skipped,
      partial: s.partial,
      ...(s.error ? { error: s.error } : {}),
    };
  }

  /**
   * A page of groups, in the order they were found (biggest files first), so
   * paging stays put while the check runs. Locks are applied again on every
   * read: a folder locked since the check started is no longer shown.
   */
  async groups(id: string, owner: string, offset: number, limit: number): Promise<{ groups: { id: number; files: DupFile[] }[]; next: number }> {
    const s = this.get(id, owner);
    const visible = await s.visible();
    const out: { id: number; files: DupFile[] }[] = [];
    let at = offset;
    for (; at < s.groups.length && out.length < limit; at++) {
      const files = s.groups[at]!.filter((f) => visible(f.path));
      if (files.length > 1) out.push({ id: at, files });
    }
    return { groups: out, next: at };
  }

  /**
   * Run just before deleting `paths`. Refuses unless every one of them is
   * still as it was when it was compared, and an unchanged copy of each stays
   * behind. Asks DSM afresh; changes nothing.
   */
  async check(id: string, owner: string, paths: string[]): Promise<void> {
    const s = this.get(id, owner);
    const visible = await s.visible();
    const chosen = new Set(paths);
    const groups = s.groups.map((g) => g.filter((f) => visible(f.path))).filter((g) => g.some((f) => chosen.has(f.path)));
    if (groups.reduce((n, g) => n + g.filter((f) => chosen.has(f.path)).length, 0) !== chosen.size) {
      throw new AppError("INVALID_REQUEST", "Some of these files aren't in the results. Check for duplicates again.");
    }
    const now = new Map<string, FileItem>();
    const all = groups.flat().map((f) => f.path);
    for (let i = 0; i < all.length; i += 100) {
      for (const f of await this.files.getInfoMany(s.dsm, all.slice(i, i + 100))) now.set(f.path.normalize("NFC"), f);
    }
    const same = (f: DupFile) => {
      const cur = now.get(f.path.normalize("NFC"));
      return Boolean(cur) && !cur!.isDir && cur!.size === f.size && (f.modifiedAt === undefined || cur!.modifiedAt === f.modifiedAt);
    };
    for (const g of groups) {
      if (g.some((f) => chosen.has(f.path) && !same(f))) {
        throw new AppError("CONFLICT", "Some of these files have changed since the check. Nothing was deleted. Check for duplicates again.");
      }
      const staying = g.filter((f) => !chosen.has(f.path));
      if (staying.length && !staying.some(same)) {
        throw new AppError("CONFLICT", "The copy that would stay has changed or gone since the check. Nothing was deleted. Check for duplicates again.");
      }
      if (!staying.length) {
        throw new AppError("CONFLICT", "This would delete the last copy of a file. Nothing was deleted. Keep at least one copy of each.");
      }
    }
  }

  stop(id: string, owner: string): void {
    this.forget(this.get(id, owner));
  }

  dropOwner(owner: string): void {
    for (const s of [...this.scans.values()]) if (s.owner === owner) this.forget(s);
  }

  /** Sign out everywhere, panic. */
  dropUser(username: string): void {
    for (const s of [...this.scans.values()]) if (s.username.toLowerCase() === username.toLowerCase()) this.forget(s);
  }

  sweep(): void {
    for (const s of [...this.scans.values()]) {
      if ((s.state === "done" || s.state === "error") && this.now() - s.seenAt > KEEP_FINISHED_MS) this.forget(s);
    }
  }

  async settled(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private get(id: string, owner: string): Scan {
    const s = this.scans.get(id);
    if (!s || s.owner !== owner) throw new AppError("NOT_FOUND", "That check has ended. Start it again.");
    s.seenAt = this.now();
    return s;
  }

  private forget(s: Scan): void {
    s.stopped = true;
    s.groups = [];
    this.scans.delete(s.id);
  }

  // --- The check itself ----------------------------------------------------------

  private async run(s: Scan, folder: string): Promise<void> {
    const candidates = await this.sameSize(s, folder);
    s.compareBytes = candidates.reduce((n, g) => n + g.length * g[0]!.size, 0);
    s.state = "comparing";
    const run = { failsInARow: 0, failed: false };
    let next = 0;
    // Biggest first: that is where the space is.
    while (next < candidates.length && candidates[next]![0]!.size >= LARGE) await this.compare(s, candidates[next++]!, run);
    const worker = async () => {
      try {
        while (next < candidates.length && !run.failed) await this.compare(s, candidates[next++]!, run);
      } catch (err) {
        // The other workers stop at their next file.
        run.failed = true;
        throw err;
      }
    };
    const workers = await Promise.allSettled(Array.from({ length: SMALL_AT_ONCE }, worker));
    const errors = workers.flatMap((w) => (w.status === "rejected" ? [w.reason as unknown] : []));
    if (errors.length) throw errors.find((e) => !(e instanceof Stopped)) ?? errors[0];
  }

  /** Every group of files with the same size, biggest first. */
  private async sameSize(s: Scan, folder: string): Promise<DupFile[][]> {
    // From 1 byte up: empty files are all "identical" and take no space.
    const task = await this.files.bigFilesStart(s.dsm, folder, 1);
    try {
      for (let wait = this.poll(); ; wait = Math.min(wait * 1.5, 2000)) {
        if (s.stopped) throw new Stopped();
        if ((await this.files.searchList(s.dsm, task, 0, 1)).finished) break;
        await sleep(wait);
      }
      const max = this.opts.maxFiles ?? MAX_FILES;
      const bySize = new Map<number, DupFile[]>();
      const seen = new Set<string>();
      for (let offset = 0; ; ) {
        if (s.stopped) throw new Stopped();
        // Sorted by size, so if there are too many files the biggest are the ones checked.
        const l = await this.files.searchList(s.dsm, task, offset, PAGE, { by: "size", dir: "desc" });
        const visible = await s.visible();
        for (const f of l.items) {
          if (f.isDir || !f.size || !visible(f.path) || seen.has(f.path)) continue;
          if (seen.size >= max) {
            s.partial = true;
            break;
          }
          seen.add(f.path);
          s.files++;
          const file: DupFile = { path: f.path, size: f.size, ...(f.modifiedAt !== undefined ? { modifiedAt: f.modifiedAt } : {}) };
          const g = bySize.get(f.size);
          if (g) g.push(file);
          else bySize.set(f.size, [file]);
        }
        offset += l.items.length;
        if (s.partial || !l.items.length || offset >= l.total) break;
      }
      return [...bySize.values()].filter((g) => g.length > 1).sort((a, b) => b[0]!.size - a[0]!.size);
    } finally {
      await this.files.searchClean(s.dsm, task);
    }
  }

  /** Splits files of one size into groups with the same MD5. */
  private async compare(s: Scan, files: DupFile[], run: { failsInARow: number; failed: boolean }): Promise<void> {
    const byHash = new Map<string, DupFile[]>();
    for (const f of files) {
      if (s.stopped || run.failed) throw new Stopped();
      // Locked, or being encrypted, since it was listed: leave it alone.
      if ((await s.visible())(f.path)) {
        try {
          const md5 = await this.md5(s, f);
          run.failsInARow = 0;
          const g = byHash.get(md5);
          if (g) g.push(f);
          else byHash.set(md5, [f]);
        } catch (err) {
          if (!(err instanceof AppError) || !FILE_ERRORS.has(err.code)) throw err;
          s.skipped++;
          if (++run.failsInARow >= MAX_FAILS_IN_A_ROW) throw err;
        }
      }
      s.comparedBytes += f.size;
    }
    for (const g of byHash.values()) if (g.length > 1 && !s.stopped) s.groups.push(g.sort((a, b) => a.path.localeCompare(b.path)));
  }

  private async md5(s: Scan, f: DupFile): Promise<string> {
    const task = await this.files.md5Start(s.dsm, f.path);
    // A DS223 hashes ~100 MB/s; allow plenty of slack (as for uploads).
    const deadline = Date.now() + 60_000 + (f.size / (10 * 1024 * 1024)) * 1000;
    try {
      for (let wait = this.poll(); ; wait = Math.min(wait * 1.5, 2000)) {
        const st = await this.files.md5Status(s.dsm, task);
        if (st.finished) {
          if (st.md5 && /^[0-9a-f]{32}$/.test(st.md5)) return st.md5;
          throw new AppError("DSM_ERROR", "The NAS couldn't compare a file.");
        }
        if (s.stopped) throw new Stopped();
        if (Date.now() > deadline) throw new AppError("DSM_ERROR", "The NAS took too long to compare a file.");
        await sleep(wait);
      }
    } finally {
      await this.files.md5Stop(s.dsm, task);
    }
  }

  private poll(): number {
    return this.opts.pollMs ?? 100;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
