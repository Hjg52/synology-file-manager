import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readdirSync, rmSync } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import type { Logger } from "pino";
import { AppError, changedError } from "../errors.js";
import type { DsmSession } from "../synology/client.js";
import { safeErr } from "../synology/client.js";
import type { FileItem, FileStation } from "../synology/filestation.js";
import { lockedError, type FolderLocks, type Lock } from "../locks/locks.js";
import {
  BLOB_RE, CHUNK, DecryptStream, EncryptStream, HEADER_LEN, INDEX_SLOTS, VAULT_HEADER, cipherRange, cipherSize, isVaultInternal, newBlobId, openIndex,
  sameHash, sealIndex, unwrapKey, wrapKey, type IndexEntry, type VaultHeader, type VaultIndex, type VaultState,
} from "./format.js";

/**
 * Encrypted folders ("vaults", TD-022).
 *
 * A locked folder can be turned into a vault: every file is read through DSM
 * with the user's own session, encrypted here, and written back into the same
 * folder as an opaque `<id>.sfm` file; names and the folder tree live only in
 * the encrypted index. Nothing is ever read or written outside File Station,
 * and DSM still decides whether the user may do each step.
 *
 * Conversion is two steps so nothing is lost by accident: "encrypt" makes
 * encrypted copies and leaves originals alone; "finish" re-reads every copy,
 * checks it decrypts to the exact original (SHA-256), and only then deletes
 * the originals. "decrypt" turns a vault back into a normal folder.
 *
 * The folder key is held in memory only while the folder is unlocked (and by
 * a running job). The password-wrapped key is stored in the folder itself
 * (`.sfm-vault`), so scripts/decrypt-vault.mjs can recover the files with
 * just the password, without this app or its database.
 */

const SKIP_DIRS = new Set(["#recycle", "@eaDir", "#snapshot", "@tmp"]);
const SAVE_EVERY_FILES = 25;
/** Attempts per file before step 1 moves on (and asks for Resume at the end). */
const FILE_ATTEMPTS = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SAVE_EVERY_MS = 15_000;
const DELETE_BATCH = 100;

export interface JobStatus {
  kind: "encrypt" | "finish" | "decrypt";
  running: boolean;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  error?: string;
  finishedAt?: number;
  /** Set by the panic button: the job stops before its next file. */
  stopped?: boolean;
}

const stopCheck = (st: JobStatus) => {
  if (st.stopped) throw new AppError("LOCKED", "Stopped by the panic button. Unlock the folder and press Resume to carry on.");
};

interface Loaded {
  idx: VaultIndex;
  /** Serialises index writes. */
  chain: Promise<unknown>;
}

const parentRel = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
const baseRel = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1);
const underRel = (rel: string, dir: string) => dir === "" || rel === dir || rel.startsWith(dir + "/");
const extOf = (name: string) => (name.lastIndexOf(".") > 0 ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : undefined);

export class Vaults {
  private readonly loaded = new Map<string, Loaded>();
  private readonly jobs = new Map<string, JobStatus>();
  /** Folder of each vault job, so the app can shut everyone out while it runs. */
  private readonly jobRoots = new Map<string, string>();
  private readonly log: Logger;

  constructor(
    private readonly files: FileStation,
    private readonly locks: FolderLocks,
    logger: Logger,
    private readonly opts: { pushTimeoutMs: number; tmpDir?: string; hold?: (dsm: DsmSession) => () => void },
  ) {
    this.log = logger.child({ module: "vault" });
    if (opts.tmpDir) {
      // Only ciphertext is ever written here; leftovers from a crash are useless and removed.
      mkdirSync(opts.tmpDir, { recursive: true, mode: 0o700 });
      for (const f of readdirSync(opts.tmpDir)) rmSync(join(opts.tmpDir, f), { force: true });
    }
  }

  /**
   * Writes a stream of ciphertext to a private temp file and returns its path.
   * Reading from DSM and writing back to DSM are separate requests: piping one
   * straight into the other stalls the download while DSM digests the upload,
   * and DSM then drops the download (seen on a DS223 as
   * UND_ERR_RES_CONTENT_LENGTH_MISMATCH on large videos).
   */
  private async spool(src: Readable, expect: number): Promise<string> {
    const tmp = join(this.opts.tmpDir!, randomBytes(12).toString("hex"));
    try {
      await pipeline(src, createWriteStream(tmp, { mode: 0o600 }));
      if ((await stat(tmp)).size !== expect) throw new AppError("DSM_UNREACHABLE", "The NAS sent a file of the wrong length.");
      return tmp;
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
  }

  // --- NAS helpers -------------------------------------------------------------

  private async readSmall(dsm: DsmSession, path: string, max = 64 * 1024 * 1024): Promise<Buffer | null> {
    try {
      const res = await this.files.download(dsm, path);
      const len = Number(res.headers["content-length"]);
      if (!Number.isNaN(len) && len > max) {
        res.body.destroy();
        throw new AppError("INTERNAL", "Encrypted folder index is unexpectedly large.");
      }
      return await buffer(res.body);
    } catch (e) {
      if (e instanceof AppError && e.code === "NOT_FOUND") return null;
      throw e;
    }
  }

  private writeSmall(dsm: DsmSession, dir: string, name: string, data: Buffer, overwrite = true): Promise<void> {
    return this.files.upload(dsm, { dest: dir, name, size: data.length, overwrite, open: () => Readable.from([data]), timeoutMs: this.opts.pushTimeoutMs });
  }

  /** Re-openable stream for DSM uploads (the client may retry once). */
  private lazy(make: () => Promise<Readable>): () => Readable {
    return () => {
      const out = new PassThrough();
      make().then(
        (src) => {
          src.on("error", (e) => out.destroy(e));
          src.pipe(out);
        },
        (e: unknown) => out.destroy(e as Error),
      );
      return out;
    };
  }

  private async deleteAndWait(dsm: DsmSession, paths: string[]): Promise<void> {
    for (let i = 0; i < paths.length; i += DELETE_BATCH) {
      const task = await this.files.deleteStart(dsm, paths.slice(i, i + DELETE_BATCH));
      for (;;) {
        const st = await this.files.deleteStatus(dsm, task);
        if (st.finished) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private async listAll(dsm: DsmSession, folder: string): Promise<FileItem[]> {
    const out: FileItem[] = [];
    for (let offset = 0; ; ) {
      const l = await this.files.list(dsm, { folderPath: folder, offset, limit: 1000, sortBy: "name", sortDir: "asc" });
      out.push(...l.items);
      offset += l.items.length;
      if (!l.items.length || offset >= l.total) return out;
    }
  }

  /** Every file and folder under root (relative paths), skipping vault and DSM system files. */
  private async walk(dsm: DsmSession, root: string): Promise<{ files: (FileItem & { rel: string })[]; dirs: string[]; blobs: string[] }> {
    const files: (FileItem & { rel: string })[] = [];
    const dirs: string[] = [];
    const blobs: string[] = [];
    const queue = [""];
    while (queue.length) {
      const rel = queue.shift()!;
      for (const it of await this.listAll(dsm, rel ? `${root}/${rel}` : root)) {
        const childRel = rel ? `${rel}/${it.name}` : it.name;
        if (it.isDir) {
          if (SKIP_DIRS.has(it.name)) continue;
          dirs.push(childRel);
          queue.push(childRel);
        } else if (rel === "" && isVaultInternal(it.name)) {
          if (BLOB_RE.test(it.name)) blobs.push(it.name);
        } else {
          files.push({ ...it, rel: childRel });
        }
      }
    }
    return { files, dirs, blobs };
  }

  // --- Header & index ------------------------------------------------------------

  async readHeader(dsm: DsmSession, root: string): Promise<VaultHeader | null> {
    const raw = await this.readSmall(dsm, `${root}/${VAULT_HEADER}`, 64 * 1024);
    if (!raw) return null;
    try {
      return JSON.parse(raw.toString("utf8")) as VaultHeader;
    } catch {
      throw new AppError("INTERNAL", "This folder's encryption header is damaged.");
    }
  }

  /** Unwraps the folder key with the password (null: wrong password). */
  async folderKey(dsm: DsmSession, lock: Lock, password: string): Promise<Buffer | null> {
    const h = await this.readHeader(dsm, lock.path);
    if (!h || h.id !== lock.vaultId) throw new AppError("INTERNAL", "This encrypted folder's key file is missing or doesn't match. Restore it from a backup, or use the recovery script.");
    return unwrapKey(h, password);
  }

  /** New password: re-wrap the same folder key (files are not re-encrypted). */
  async rewrap(dsm: DsmSession, lock: Lock, fk: Buffer, newPassword: string): Promise<void> {
    const h = await wrapKey(fk, newPassword, lock.vaultId!);
    await this.writeSmall(dsm, lock.path, VAULT_HEADER, Buffer.from(JSON.stringify(h, null, 2)));
  }

  async loadIndex(dsm: DsmSession, lock: Lock, fk: Buffer, force = false): Promise<VaultIndex> {
    const hit = this.loaded.get(lock.vaultId!);
    if (hit && !force) return hit.idx;
    let best: VaultIndex | null = null;
    for (const slot of INDEX_SLOTS) {
      const raw = await this.readSmall(dsm, `${lock.path}/${slot}`);
      const idx = raw ? openIndex(fk, raw, lock.vaultId!) : null;
      if (idx && (!best || idx.gen > best.gen)) best = idx;
    }
    if (!best) throw new AppError("INTERNAL", "This encrypted folder's index can't be read. Use the recovery script with your password.");
    this.loaded.set(lock.vaultId!, { idx: best, chain: Promise.resolve() });
    return best;
  }

  /** Applies `change` to the index and saves it (serialised per vault). */
  async mutate<T>(dsm: DsmSession, lock: Lock, fkIn: Buffer, change: (idx: VaultIndex) => T): Promise<T> {
    // Our own copy: the caller's key is zeroed if the folder is locked meanwhile.
    const fk = Buffer.from(fkIn);
    if (fk.every((b) => b === 0)) throw new AppError("LOCKED", "This folder was locked. Unlock it and try again.");
    await this.loadIndex(dsm, lock, fk);
    const l = this.loaded.get(lock.vaultId!)!;
    const run = l.chain.then(async () => {
      const draft: VaultIndex = structuredClone(l.idx);
      const result = change(draft);
      draft.gen = l.idx.gen + 1;
      const sealed = sealIndex(fk, draft, lock.vaultId!);
      // Never write an index we couldn't read back.
      if (!openIndex(fk, sealed, lock.vaultId!)) throw new AppError("INTERNAL", "Couldn't save the encrypted folder's index.");
      await this.writeSmall(dsm, lock.path, INDEX_SLOTS[draft.gen % 2]!, sealed);
      l.idx = draft;
      return result;
    });
    l.chain = run.catch(() => undefined);
    return run.finally(() => fk.fill(0));
  }

  forget(vaultId: string): void {
    this.loaded.delete(vaultId);
  }

  // --- Access from routes ----------------------------------------------------------

  /**
   * If `path` is inside an unlocked, fully encrypted folder, returns what the
   * routes need to serve it virtually. Folders still being converted are
   * refused while a job runs.
   */
  async resolve(username: string, sessionId: string, dsm: DsmSession, path: string): Promise<{ lock: Lock; fk: Buffer; rel: string; idx: VaultIndex } | null> {
    const lock = await this.locks.covering(username, path);
    if (!lock?.vaultId) return null;
    const fk = this.locks.keyFor(sessionId, lock.id);
    if (!fk) {
      // Unlocked on this device before the folder became encrypted, so this
      // session has no key. Treating it as a plain folder would show it empty
      // and let uploads land unencrypted: lock it and ask for the password.
      if (this.locks.isUnlocked(sessionId, lock.id)) {
        this.locks.lock(sessionId, lock.id);
        throw lockedError();
      }
      return null; // still locked: the lock guard refuses it
    }
    const job = this.jobs.get(lock.vaultId);
    if (job?.running) throw new AppError("BUSY", `This folder is being ${job.kind === "decrypt" ? "decrypted" : "encrypted"} (${job.done} of ${job.total} files). Try again when it has finished.`);
    const idx = await this.loadIndex(dsm, lock, fk);
    if (idx.state !== "encrypted") return null; // "copies": originals still there, browse normally
    const rel = path.length > lock.path.length ? path.slice(lock.path.length + 1) : "";
    return { lock, fk, rel, idx };
  }

  item(lock: Lock, e: IndexEntry): FileItem {
    const name = baseRel(e.path);
    return {
      name,
      path: `${lock.path}/${e.path}`,
      isDir: e.dir,
      size: e.dir ? undefined : e.size,
      modifiedAt: e.mtime,
      ext: e.dir ? undefined : extOf(name),
      access: { read: true, write: true, delete: true },
    };
  }

  find(idx: VaultIndex, rel: string): IndexEntry | undefined {
    return idx.entries.find((e) => e.path === rel);
  }

  list(lock: Lock, idx: VaultIndex, rel: string, sort: { by: string; dir: "asc" | "desc" }): FileItem[] {
    if (rel && !this.find(idx, rel)?.dir) throw new AppError("NOT_FOUND", "That folder doesn't exist.");
    const kids = idx.entries.filter((e) => parentRel(e.path) === rel).map((e) => this.item(lock, e));
    const k = sort.by;
    kids.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      const v =
        k === "size" ? (a.size ?? 0) - (b.size ?? 0) : k === "mtime" ? (a.modifiedAt ?? 0) - (b.modifiedAt ?? 0) : k === "type" ? (a.ext ?? "").localeCompare(b.ext ?? "") : a.name.localeCompare(b.name, undefined, { numeric: true });
      return sort.dir === "asc" ? v : -v;
    });
    return kids;
  }

  search(lock: Lock, idx: VaultIndex, rel: string, q: string): FileItem[] {
    const needle = q.toLowerCase();
    return idx.entries.filter((e) => e.path !== rel && underRel(e.path, rel) && baseRel(e.path).toLowerCase().includes(needle)).map((e) => this.item(lock, e));
  }

  /**
   * Decrypted bytes of a file, optionally a byte range. Uses DSM ranges when
   * DSM honours them; otherwise skips through the ciphertext itself.
   */
  async open(dsm: DsmSession, lock: Lock, fkIn: Buffer, e: IndexEntry, range?: { start: number; end: number }): Promise<Readable> {
    const fk = Buffer.from(fkIn);
    const size = e.size ?? 0;
    const blob = `${lock.path}/${e.id}.sfm`;
    if (!range || size === 0) {
      const res = await this.files.download(dsm, blob);
      return res.body.pipe(new DecryptStream(fk, size)).on("close", () => fk.fill(0));
    }
    const r = cipherRange(size, range.start, range.end);
    const head = await this.files.download(dsm, blob, `bytes=0-${HEADER_LEN - 1}`);
    const headerBuf = (await buffer(head.body)).subarray(0, HEADER_LEN);
    const res = await this.files.download(dsm, blob, `bytes=${r.from}-${r.to}`);
    let src: Readable = res.body;
    if (res.statusCode !== 206) {
      // Whole file came back: drop bytes before the first needed chunk.
      let toSkip = r.from;
      src = res.body.pipe(
        new Transform({
          transform(chunk: Buffer, _e, cb) {
            if (toSkip >= chunk.length) {
              toSkip -= chunk.length;
              return cb();
            }
            const out = chunk.subarray(toSkip);
            toSkip = 0;
            cb(null, out);
          },
        }),
      );
    }
    const dec = new DecryptStream(fk, size, { header: headerBuf, fromChunk: r.first, skip: range.start - r.first * CHUNK, take: range.end - range.start + 1 });
    src.on("error", (err) => dec.destroy(err));
    return src.pipe(dec);
  }

  /** Encrypts a plaintext stream factory into a new blob; returns its id and hash. */
  async putBlob(dsm: DsmSession, lock: Lock, fkIn: Buffer, size: number, source: () => Promise<Readable>): Promise<{ id: string; sha256: string }> {
    const fk = Buffer.from(fkIn);
    if (fk.every((b) => b === 0)) throw new AppError("LOCKED", "This folder was locked. Unlock it and try again.");
    const id = newBlobId();
    let enc: EncryptStream | null = null;
    let tmp: string | null = null;
    try {
      if (this.opts.tmpDir) {
        // Encrypt to a local temp file first (ciphertext only), then upload it.
        const src = await source();
        enc = new EncryptStream(fk, size);
        src.on("error", (e) => enc!.destroy(e));
        tmp = await this.spool(src.pipe(enc), cipherSize(size));
      }
      const spooled = tmp;
      await this.files.upload(dsm, {
        dest: lock.path,
        name: `${id}.sfm`,
        size: cipherSize(size),
        overwrite: false,
        timeoutMs: this.opts.pushTimeoutMs,
        open: spooled
          ? () => createReadStream(spooled)
          : this.lazy(async () => {
              const src = await source();
              enc = new EncryptStream(fk, size);
              src.on("error", (e) => enc!.destroy(e));
              return src.pipe(enc);
            }),
      });
    } catch (e) {
      // A half-written copy must not linger in the folder.
      await this.deleteAndWait(dsm, [`${lock.path}/${id}.sfm`]).catch(() => undefined);
      throw e;
    } finally {
      fk.fill(0);
      if (tmp) await unlink(tmp).catch(() => undefined);
    }
    return { id, sha256: (enc as EncryptStream | null)!.sha256() };
  }

  /** Reads a blob back in full and checks it decrypts to the expected hash. */
  async verifyBlob(dsm: DsmSession, lock: Lock, fk: Buffer, e: IndexEntry): Promise<boolean> {
    try {
      const res = await this.files.download(dsm, `${lock.path}/${e.id}.sfm`);
      const dec = new DecryptStream(fk, e.size ?? 0);
      await pipeline(res.body, dec, async (src) => {
        for await (const _ of src) void _;
      });
      return Boolean(e.sha256) && sameHash(dec.sha256(), e.sha256!);
    } catch {
      return false;
    }
  }

  // --- Virtual file operations (encrypted state) -----------------------------------

  async mkdir(dsm: DsmSession, lock: Lock, fk: Buffer, parent: string, name: string): Promise<FileItem> {
    const rel = parent ? `${parent}/${name}` : name;
    const e = await this.mutate(dsm, lock, fk, (idx) => {
      if (parent && !this.find(idx, parent)?.dir) throw new AppError("NOT_FOUND", "That folder doesn't exist.");
      if (this.find(idx, rel)) throw new AppError("CONFLICT", "Something with that name already exists here.");
      const entry: IndexEntry = { path: rel, dir: true, mtime: Math.floor(Date.now() / 1000) };
      idx.entries.push(entry);
      return entry;
    });
    return this.item(lock, e);
  }

  async rename(dsm: DsmSession, lock: Lock, fk: Buffer, rel: string, name: string): Promise<FileItem> {
    const to = parentRel(rel) ? `${parentRel(rel)}/${name}` : name;
    const e = await this.mutate(dsm, lock, fk, (idx) => {
      const entry = this.find(idx, rel);
      if (!entry) throw new AppError("NOT_FOUND", "That item doesn't exist.");
      if (this.find(idx, to)) throw new AppError("CONFLICT", "Something with that name already exists here.");
      for (const x of idx.entries) if (underRel(x.path, rel)) x.path = to + x.path.slice(rel.length);
      return entry;
    });
    return this.item(lock, e);
  }

  /** Removes items from the index; returns blob paths for DSM to delete. */
  async remove(dsm: DsmSession, lock: Lock, fk: Buffer, rels: string[]): Promise<string[]> {
    return this.mutate(dsm, lock, fk, (idx) => {
      for (const r of rels) if (!this.find(idx, r)) throw new AppError("NOT_FOUND", "That item doesn't exist any more.");
      const gone = idx.entries.filter((e) => rels.some((r) => underRel(e.path, r)));
      idx.entries = idx.entries.filter((e) => !gone.includes(e));
      return gone.filter((e) => e.id).map((e) => `${lock.path}/${e.id}.sfm`);
    });
  }

  /** Adds an uploaded file (already encrypted into a blob). */
  async addFile(dsm: DsmSession, lock: Lock, fk: Buffer, rel: string, blob: { id: string; sha256: string }, size: number, mtime: number | undefined, overwrite: boolean, expectSha256?: string): Promise<string[]> {
    return this.mutate(dsm, lock, fk, (idx) => {
      const p = parentRel(rel);
      if (p && !this.find(idx, p)?.dir) throw new AppError("NOT_FOUND", "That folder doesn't exist any more.");
      const old = this.find(idx, rel);
      // Checked under the index lock, so nothing can change in between.
      if (expectSha256 && old?.sha256 !== expectSha256) throw changedError(Boolean(old));
      if (old && (old.dir || !overwrite)) throw new AppError("CONFLICT", "A file with that name already exists here.");
      idx.entries = idx.entries.filter((e) => e !== old);
      idx.entries.push({ path: rel, dir: false, id: blob.id, size, sha256: blob.sha256, mtime: mtime ? Math.floor(mtime / 1000) : Math.floor(Date.now() / 1000) });
      return old?.id ? [`${lock.path}/${old.id}.sfm`] : [];
    });
  }

  // --- Conversion jobs ---------------------------------------------------------------

  job(vaultId: string | null): JobStatus | null {
    return vaultId ? (this.jobs.get(vaultId) ?? null) : null;
  }

  /** Folders being encrypted or decrypted right now (any user). */
  busyRoots(): string[] {
    return [...this.jobs].filter(([, st]) => st.running).map(([id]) => this.jobRoots.get(id)!).filter(Boolean);
  }

  /** Panic button: running jobs of these folders stop before their next file. */
  stop(vaultIds: (string | null)[]): void {
    for (const id of vaultIds) {
      const st = id ? this.jobs.get(id) : undefined;
      if (st?.running) st.stopped = true;
    }
  }

  private startJob(dsm: DsmSession, lock: Lock, kind: JobStatus["kind"], run: (st: JobStatus) => Promise<void>): JobStatus {
    const prev = this.jobs.get(lock.vaultId!);
    if (prev?.running) throw new AppError("CONFLICT", "This folder is already being converted.");
    const st: JobStatus = { kind, running: true, done: 0, total: 0, bytesDone: 0, bytesTotal: 0 };
    this.jobs.set(lock.vaultId!, st);
    this.jobRoots.set(lock.vaultId!, lock.path);
    // The job keeps its DSM sign-in until it ends, even if the browser signs out or times out.
    const release = this.opts.hold?.(dsm) ?? (() => undefined);
    void run(st)
      .catch((err: unknown) => {
        st.error = err instanceof AppError ? err.message : "Something went wrong. Press Resume to continue where it stopped.";
        this.log.warn({ op: `vault_${kind}`, err: safeErr(err) }, "vault job failed");
      })
      .finally(() => {
        st.running = false;
        st.finishedAt = Date.now();
        release();
      });
    return st;
  }

  /** Creates the vault header for a new encrypted folder. Returns the new folder key. */
  async create(dsm: DsmSession, root: string, password: string): Promise<{ vaultId: string; fk: Buffer }> {
    if (await this.readHeader(dsm, root)) throw new AppError("CONFLICT", "This folder already contains an encrypted folder's key file (.sfm-vault). Use the recovery script, or move that file away first.");
    const vaultId = randomBytes(16).toString("base64url");
    const fk = randomBytes(32);
    await this.writeSmall(dsm, root, VAULT_HEADER, Buffer.from(JSON.stringify(await wrapKey(fk, password, vaultId), null, 2)), false);
    const idx: VaultIndex = { v: 1, gen: 0, state: "encrypting", entries: [] };
    await this.writeSmall(dsm, root, INDEX_SLOTS[0], sealIndex(fk, idx, vaultId));
    this.loaded.set(vaultId, { idx, chain: Promise.resolve() });
    return { vaultId, fk };
  }

  /**
   * Step 1 (and resume): encrypt every file not yet encrypted, or changed
   * since. Originals are left in place.
   */
  encrypt(dsm: DsmSession, lock: Lock, fk: Buffer): JobStatus {
    const key = Buffer.from(fk);
    return this.startJob(dsm, lock, "encrypt", async (st) => {
      try {
        await this.mutate(dsm, lock, key, (idx) => {
          if (idx.state === "encrypted" || idx.state === "decrypting") throw new AppError("CONFLICT", "This folder is already encrypted.");
          idx.state = "encrypting";
        });
        await this.encryptPass(dsm, lock, key, st);
        await this.mutate(dsm, lock, key, (idx) => void (idx.state = "copies"));
      } finally {
        key.fill(0);
      }
    });
  }

  private async encryptPass(dsm: DsmSession, lock: Lock, fk: Buffer, st: JobStatus): Promise<void> {
    const { files, dirs, blobs } = await this.walk(dsm, lock.path);
    const idx = await this.loadIndex(dsm, lock, fk);
    const byPath = new Map(idx.entries.map((e) => [e.path, e]));
    // Copies an interrupted run made but never recorded: nothing points at them.
    const known = new Set(idx.entries.map((e) => (e.id ? `${e.id}.sfm` : "")));
    const orphans = blobs.filter((b) => !known.has(b)).map((b) => `${lock.path}/${b}`);
    if (orphans.length) await this.deleteAndWait(dsm, orphans).catch(() => undefined);
    const todo = files.filter((f) => {
      const e = byPath.get(f.rel);
      return !e || e.dir || !e.original || e.size !== (f.size ?? 0) || e.mtime !== f.modifiedAt;
    });
    st.total = todo.length;
    st.bytesTotal = todo.reduce((n, f) => n + (f.size ?? 0), 0);
    const missingDirs = dirs.filter((d) => !byPath.get(d)?.dir);
    if (missingDirs.length) await this.mutate(dsm, lock, fk, (x) => void x.entries.push(...missingDirs.map((d) => ({ path: d, dir: true }))));

    let batch: IndexEntry[] = [];
    let stale: string[] = [];
    let lastSave = Date.now();
    const flush = async () => {
      if (!batch.length) return;
      const add = batch;
      batch = [];
      await this.mutate(dsm, lock, fk, (x) => {
        const paths = new Set(add.map((a) => a.path));
        x.entries = x.entries.filter((e) => !paths.has(e.path)).concat(add);
      });
      if (stale.length) {
        const drop = stale;
        stale = [];
        await this.deleteAndWait(dsm, drop).catch(() => undefined);
      }
      lastSave = Date.now();
    };
    let failed = 0;
    try {
      for (const f of todo) {
        stopCheck(st);
        const size = f.size ?? 0;
        let blob: { id: string; sha256: string } | null = null;
        for (let attempt = 1; !blob; attempt++) {
          try {
            blob = await this.putBlob(dsm, lock, fk, size, async () => (await this.files.download(dsm, f.path)).body);
          } catch (e) {
            // Locked, stopped or signed out: give up now. A dropped connection: try again.
            if (e instanceof AppError && (e.code === "LOCKED" || e.code === "UNAUTHENTICATED" || e.code === "SESSION_EXPIRED")) throw e;
            this.log.warn({ op: "vault_encrypt_file", attempt, err: safeErr(e) }, "encrypting a file failed");
            if (attempt >= FILE_ATTEMPTS) break;
            await sleep(2000 * attempt);
            stopCheck(st);
          }
        }
        if (!blob) {
          failed++;
          continue;
        }
        const old = byPath.get(f.rel);
        if (old?.id) stale.push(`${lock.path}/${old.id}.sfm`);
        batch.push({ path: f.rel, dir: false, id: blob.id, size, mtime: f.modifiedAt, sha256: blob.sha256, original: true });
        st.done++;
        st.bytesDone += size;
        if (batch.length >= SAVE_EVERY_FILES || Date.now() - lastSave > SAVE_EVERY_MS) await flush();
      }
    } finally {
      // Keep whatever was finished, even when stopping early.
      await flush();
    }
    if (failed) {
      throw new AppError(
        "DSM_UNREACHABLE",
        `${failed} file${failed === 1 ? "" : "s"} couldn't be encrypted because the connection to the NAS kept dropping. Your originals are untouched. Press Resume to try ${failed === 1 ? "it" : "them"} again.`,
      );
    }
  }

  /**
   * Step 2: catch up on files changed since step 1, verify every encrypted
   * copy against its original's hash, then delete the originals (files one by
   * one, then folders that are left empty). Never deletes a file whose copy
   * didn't verify.
   */
  finish(dsm: DsmSession, lock: Lock, fk: Buffer): JobStatus {
    const key = Buffer.from(fk);
    return this.startJob(dsm, lock, "finish", async (st) => {
      try {
        const idx0 = await this.loadIndex(dsm, lock, key, true);
        if (idx0.state !== "copies" && idx0.state !== "encrypting") throw new AppError("CONFLICT", "Run step 1 (encrypt) first.");
        await this.encryptPass(dsm, lock, key, st);
        const idx = await this.loadIndex(dsm, lock, key);
        const originals = idx.entries.filter((e) => !e.dir && e.original);
        st.kind = "finish";
        st.done = 0;
        st.total = originals.length;
        st.bytesDone = 0;
        st.bytesTotal = originals.reduce((n, e) => n + (e.size ?? 0), 0);
        const { files } = await this.walk(dsm, lock.path);
        const onNas = new Map(files.map((f) => [f.rel, f]));
        const deletable: string[] = [];
        for (const e of originals) {
          stopCheck(st);
          if (!(await this.verifyBlob(dsm, lock, key, e))) {
            throw new AppError("INTERNAL", `An encrypted copy didn't verify, so no originals were deleted. Press Resume to encrypt it again.`);
          }
          const orig = onNas.get(e.path);
          if (orig && (orig.size ?? 0) === e.size && orig.modifiedAt === e.mtime) deletable.push(orig.path);
          st.done++;
          st.bytesDone += e.size ?? 0;
        }
        // Anything on the NAS that isn't verified-and-unchanged stays. Encrypt
        // it first (Resume) if it was added at the last moment.
        const unconverted = files.filter((f) => !deletable.includes(f.path));
        if (unconverted.length) throw new AppError("CONFLICT", "Files changed while this ran. Press Resume to encrypt them too; nothing was deleted.");
        stopCheck(st);
        await this.deleteAndWait(dsm, deletable);
        const { dirs } = await this.walk(dsm, lock.path);
        for (const d of dirs.sort((a, b) => b.split("/").length - a.split("/").length)) {
          const left = await this.listAll(dsm, `${lock.path}/${d}`);
          if (left.every((x) => x.isDir && SKIP_DIRS.has(x.name))) await this.deleteAndWait(dsm, [`${lock.path}/${d}`]);
        }
        await this.mutate(dsm, lock, key, (x) => {
          x.state = "encrypted";
          for (const e of x.entries) delete e.original;
        });
      } finally {
        key.fill(0);
      }
    });
  }

  /**
   * Cancels a conversion that hasn't deleted any originals yet (states
   * "encrypting"/"copies"): removes the encrypted copies, index and key file.
   */
  async discard(dsm: DsmSession, lock: Lock, fk: Buffer): Promise<void> {
    if (this.jobs.get(lock.vaultId!)?.running) throw new AppError("CONFLICT", "Wait for the running step to finish first.");
    const idx = await this.loadIndex(dsm, lock, fk, true);
    if (idx.state !== "encrypting" && idx.state !== "copies") throw new AppError("CONFLICT", "The originals are already gone: decrypt the folder instead.");
    const internal = (await this.listAll(dsm, lock.path)).filter((f) => !f.isDir && isVaultInternal(f.name)).map((f) => f.path);
    await this.deleteAndWait(dsm, internal);
    this.forget(lock.vaultId!);
    this.jobs.delete(lock.vaultId!);
  }

  /** Turns an encrypted folder back into a normal one. Resumable. */
  decrypt(dsm: DsmSession, lock: Lock, fk: Buffer, onDone: () => Promise<void>): JobStatus {
    const key = Buffer.from(fk);
    return this.startJob(dsm, lock, "decrypt", async (st) => {
      try {
        await this.mutate(dsm, lock, key, (x) => {
          if (x.state === "encrypting" || x.state === "copies") throw new AppError("CONFLICT", "The originals are still in the folder: just remove the encryption instead.");
          x.state = "decrypting";
        });
        const idx = await this.loadIndex(dsm, lock, key);
        const { files, dirs } = await this.walk(dsm, lock.path);
        const have = new Set(dirs);
        const present = new Map(files.map((f) => [f.rel, f]));
        for (const d of idx.entries.filter((e) => e.dir).sort((a, b) => a.path.split("/").length - b.path.split("/").length)) {
          if (have.has(d.path)) continue;
          const p = parentRel(d.path);
          await this.files.createFolder(dsm, p ? `${lock.path}/${p}` : lock.path, baseRel(d.path));
          have.add(d.path);
        }
        const todo = idx.entries.filter((e) => !e.dir);
        st.total = todo.length;
        st.bytesTotal = todo.reduce((n, e) => n + (e.size ?? 0), 0);
        for (const e of todo) {
          stopCheck(st);
          if (present.get(e.path)?.size === e.size) {
            // Already written by an earlier, interrupted run.
            st.done++;
            st.bytesDone += e.size ?? 0;
            continue;
          }
          const p = parentRel(e.path);
          let dec: DecryptStream | null = null;
          // Fetch the encrypted copy to a temp file first (still ciphertext), so the
          // download never waits on the upload; decrypt while uploading from it.
          const tmp = this.opts.tmpDir ? await this.spool((await this.files.download(dsm, `${lock.path}/${e.id}.sfm`)).body, cipherSize(e.size ?? 0)) : null;
          try {
            await this.files.upload(dsm, {
              dest: p ? `${lock.path}/${p}` : lock.path,
              name: baseRel(e.path),
              size: e.size ?? 0,
              mtime: e.mtime ? e.mtime * 1000 : undefined,
              overwrite: true,
              timeoutMs: this.opts.pushTimeoutMs,
              open: this.lazy(async () => {
                const body = tmp ? createReadStream(tmp) : (await this.files.download(dsm, `${lock.path}/${e.id}.sfm`)).body;
                dec = new DecryptStream(key, e.size ?? 0);
                body.on("error", (err) => dec!.destroy(err));
                return body.pipe(dec);
              }),
            });
          } finally {
            if (tmp) await unlink(tmp).catch(() => undefined);
          }
          if (e.sha256 && !sameHash((dec as DecryptStream | null)!.sha256(), e.sha256)) throw new AppError("INTERNAL", "A file didn't decrypt to its original content; stopped.");
          st.done++;
          st.bytesDone += e.size ?? 0;
        }
        // Only what is really there (DSM fails a delete that names a missing file).
        const internal = (await this.listAll(dsm, lock.path)).filter((f) => !f.isDir && isVaultInternal(f.name)).map((f) => f.path);
        await this.deleteAndWait(dsm, internal);
        this.forget(lock.vaultId!);
        await onDone();
      } finally {
        key.fill(0);
      }
    });
  }
}

export type { VaultState };
