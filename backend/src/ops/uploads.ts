import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { Logger } from "pino";
import { AppError, changedError } from "../errors.js";
import type { DsmSession } from "../synology/client.js";
import { safeErr } from "../synology/client.js";
import type { FileStation } from "../synology/filestation.js";

/**
 * Chunked, parallel, resumable, verified uploads (TD-035).
 *
 * The browser splits a file into fixed-size chunks and sends several at once.
 * Each chunk is written at its own position in a sparse staging file on the
 * app's data volume (encrypted, see TD-022), so chunks may arrive in any order
 * and a failed one is simply sent again. Each chunk carries a SHA-256 of its
 * bytes, checked as it streams in; chunks may arrive gzip-compressed.
 *
 * When every chunk is in, the staged file is streamed to DSM with the user's
 * own session (File Station's Upload takes one request per file). While it
 * streams, each chunk is hashed again (catches a bad staging disk) and an MD5
 * of the whole file is computed; afterwards DSM is asked for the MD5 of the
 * file it stored, so the copy on the NAS is checked end to end.
 *
 * Nothing is ever held in memory beyond one stream buffer per chunk.
 */

/** Size of every chunk but the last. Small enough to hash in a phone's memory and to resend cheaply. */
export const CHUNK_SIZE = 8 * 1024 * 1024;
/** Largest request body accepted for one chunk (gzip can grow incompressible data slightly). */
export const CHUNK_BODY_LIMIT = CHUNK_SIZE + 1024 * 1024;
/** Chunks of one upload being written at the same time. */
export const PARALLEL_CHUNKS = 4;
/** `expectSha256` is for small, editable files: a NAS copy longer than this can't be the one that was opened. */
const EXPECT_MAX_BYTES = 2 * 1024 * 1024;
const FREE_SPACE_HEADROOM = 512 * 1024 * 1024;
/** Uploads of one session still receiving data, and in all (receiving, saving or verifying). */
const MAX_RECEIVING_PER_SESSION = 16;
const MAX_ACTIVE_PER_SESSION = 32;
const STALE_RECEIVING_MS = 6 * 3_600_000;
const KEEP_FINISHED_MS = 30 * 60_000;
const PUSH_ATTEMPTS = 3;
/**
 * Saving to the NAS adapts to file size (TD-037): up to PUSH_CAPACITY small
 * files at once (they mostly wait on DSM round trips), large files count
 * double so at most two stream into the DS223 together.
 */
const PUSH_CAPACITY = 4;
const LARGE_PUSH_BYTES = 64 * 1024 * 1024;
export const pushWeight = (size: number): number => (size >= LARGE_PUSH_BYTES ? 2 : 1);

/** First-come, first-served gate where each job takes `weight` of `capacity`. */
export class WeightedGate {
  private used = 0;
  private readonly waiting: { weight: number; go: () => void }[] = [];
  constructor(private readonly capacity: number) {}

  async run<T>(weight: number, fn: () => Promise<T>): Promise<T> {
    const w = Math.min(Math.max(1, weight), this.capacity);
    if (this.waiting.length || this.used + w > this.capacity) {
      await new Promise<void>((go) => this.waiting.push({ weight: w, go }));
    } else this.used += w;
    try {
      return await fn();
    } finally {
      this.used -= w;
      // Wake waiters strictly in order, so a large file isn't starved by small ones.
      while (this.waiting.length && this.used + this.waiting[0]!.weight <= this.capacity) {
        const next = this.waiting.shift()!;
        this.used += next.weight;
        next.go();
      }
    }
  }
}

export type UploadState = "receiving" | "pushing" | "verifying" | "done" | "error";
export type VerifyMode = "md5" | "size" | "off";

interface Upload {
  id: string;
  owner: string;
  username: string;
  dest: string;
  name: string;
  size: number;
  mtime?: number;
  overwrite: boolean;
  /** Replace the NAS copy only if it still has this SHA-256 (text editor). */
  expectSha256?: string;
  /** May be picked up again by a later create() of the same file. */
  resume: boolean;
  chunkSize: number;
  /** SHA-256 of each received chunk's plaintext; undefined = not received. */
  digests: (Buffer | undefined)[];
  /** Chunks being written right now. */
  writing: Set<number>;
  received: number;
  /** Bytes streamed to DSM so far (during "pushing"). */
  pushed: number;
  state: UploadState;
  /** How the NAS copy was checked, once done. */
  verified?: "md5" | "size" | "none";
  error?: { code: string; message: string };
  file: string;
  /** Staged bytes are AES-256-CTR encrypted under this per-upload key, held only in memory. */
  key: Buffer;
  iv: Buffer;
  updatedAt: number;
}

/** What a custom push (e.g. into an encrypted folder) receives. */
export interface StagedUpload {
  dest: string;
  name: string;
  size: number;
  mtime?: number;
  overwrite: boolean;
  /** Fail with CHANGED unless the file being replaced has this SHA-256. */
  expectSha256?: string;
  /** Opens the staged plaintext (decrypted on the fly, re-checked against the chunk hashes). */
  open: () => Readable;
}

/** AES-256-CTR positioned at `offset`, so chunks can be encrypted independently. */
function ctrAt(decrypt: boolean, key: Buffer, iv: Buffer, offset: number) {
  let ctr = BigInt("0x" + iv.toString("hex")) + BigInt(Math.floor(offset / 16));
  ctr &= (1n << 128n) - 1n;
  const at = Buffer.from(ctr.toString(16).padStart(32, "0"), "hex");
  const c = decrypt ? createDecipheriv("aes-256-ctr", key, at) : createCipheriv("aes-256-ctr", key, at);
  if (offset % 16) c.update(Buffer.alloc(offset % 16));
  return c;
}

export interface UploadStatus {
  id: string;
  name: string;
  dest: string;
  size: number;
  received: number;
  pushed: number;
  state: UploadState;
  chunkSize: number;
  /** Indexes of chunks already received (only while receiving), so a client can resume. */
  doneChunks?: number[];
  verified?: "md5" | "size" | "none";
  error?: { code: string; message: string };
}

export interface ChunkInput {
  offset: number;
  /** Bytes this chunk holds once decoded. */
  length: number;
  /** SHA-256 of the decoded bytes, if the client sent one. */
  sha256?: Buffer;
  gzip?: boolean;
}

export interface UploadOptions {
  dir: string;
  maxBytes: number;
  pushTimeoutMs: number;
  pushConcurrency?: number;
  chunkSize?: number;
  verify?: VerifyMode;
  /** Poll interval for DSM's MD5 task (tests shorten it). */
  verifyPollMs?: number;
  now?: () => number;
}

export class UploadManager {
  private readonly uploads = new Map<string, Upload>();
  private readonly pushGate: WeightedGate;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly chunkSize: number;
  /** Resolves when all in-flight pushes settle (tests). */
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly files: FileStation,
    logger: Logger,
    private readonly opts: UploadOptions,
  ) {
    this.pushGate = new WeightedGate(opts.pushConcurrency ?? PUSH_CAPACITY);
    this.now = opts.now ?? Date.now;
    this.log = logger.child({ module: "uploads" });
    this.chunkSize = opts.chunkSize ?? CHUNK_SIZE;
  }

  /** Wipe leftovers from a previous run. */
  async init(): Promise<void> {
    await mkdir(this.opts.dir, { recursive: true });
    for (const f of await readdir(this.opts.dir)) await rm(join(this.opts.dir, f), { force: true, recursive: true });
  }

  /**
   * Start an upload, or pick up an unfinished one of the same file (same
   * account, folder, name, size and modified time), e.g. after a page reload
   * or a new sign-in. The caller has already checked the destination.
   */
  async create(owner: string, username: string, input: { dest: string; name: string; size: number; mtime?: number; overwrite: boolean; expectSha256?: string; resume?: boolean }): Promise<UploadStatus> {
    if (input.size > this.opts.maxBytes) {
      throw new AppError("INVALID_REQUEST", `Files larger than ${formatBytes(this.opts.maxBytes)} can't be uploaded here.`);
    }
    const resume = input.resume ?? true;
    const resumable = [...this.uploads.values()].find(
      (u) =>
        resume &&
        u.resume &&
        u.state === "receiving" &&
        u.username === username &&
        u.dest === input.dest &&
        u.name === input.name &&
        u.size === input.size &&
        u.mtime === input.mtime &&
        u.writing.size === 0,
    );
    if (resumable) {
      resumable.owner = owner;
      resumable.overwrite = input.overwrite;
      resumable.updatedAt = this.now();
      return view(resumable, true);
    }
    const active = [...this.uploads.values()].filter((u) => u.owner === owner && (u.state === "receiving" || u.state === "pushing" || u.state === "verifying"));
    if (active.length >= MAX_ACTIVE_PER_SESSION || active.filter((u) => u.state === "receiving").length >= MAX_RECEIVING_PER_SESSION) throw new AppError("BUSY", "Too many uploads in progress. Wait for some to finish.");
    const reserved = [...this.uploads.values()].filter((u) => u.state === "receiving" || u.state === "pushing").reduce((n, u) => n + u.size, 0);
    const fs = await statfs(this.opts.dir);
    const free = Number(fs.bavail) * Number(fs.bsize);
    if (free - reserved - input.size < FREE_SPACE_HEADROOM) {
      throw new AppError("BUSY", "The server doesn't have enough temporary space for this upload right now.");
    }
    const id = randomBytes(16).toString("base64url");
    const file = join(this.opts.dir, id);
    const fh = await open(file, "wx", 0o600);
    try {
      // Sparse: takes no space until chunks land, and lets chunks be written at their own offsets.
      await fh.truncate(input.size);
    } finally {
      await fh.close();
    }
    const chunks = Math.ceil(input.size / this.chunkSize);
    const u: Upload = {
      id,
      owner,
      username,
      ...input,
      resume,
      chunkSize: this.chunkSize,
      digests: new Array<Buffer | undefined>(chunks).fill(undefined),
      writing: new Set(),
      received: 0,
      pushed: 0,
      state: "receiving",
      file,
      key: randomBytes(32),
      iv: randomBytes(16),
      updatedAt: this.now(),
    };
    this.uploads.set(id, u);
    return view(u, true);
  }

  status(id: string, owner: string): UploadStatus {
    return view(this.get(id, owner), true);
  }

  /**
   * Write one chunk at its own position. Chunks may arrive in any order and in
   * parallel; a chunk sent again (e.g. after a lost response) replaces itself.
   */
  async writeChunk(id: string, owner: string, input: ChunkInput, body: Readable): Promise<UploadStatus> {
    const u = this.get(id, owner);
    const drain = () => body.resume();
    if (u.state !== "receiving") {
      drain();
      throw new AppError("CONFLICT", "This upload is no longer accepting data.");
    }
    const { offset, length } = input;
    const index = offset / u.chunkSize;
    const expected = Math.min(u.chunkSize, u.size - offset);
    if (!Number.isSafeInteger(index) || index < 0 || index >= u.digests.length || length !== expected) {
      drain();
      throw new AppError("INVALID_REQUEST", `Chunks must be ${u.chunkSize} bytes and start at a multiple of that.`);
    }
    if (u.writing.has(index)) {
      drain();
      throw new AppError("CONFLICT", "This chunk is already being written.");
    }
    if (u.writing.size >= PARALLEL_CHUNKS) {
      drain();
      throw new AppError("BUSY", "Too many chunks of this upload at once. Try again shortly.");
    }
    u.writing.add(index);
    if (u.digests[index]) {
      // Sent again: forget the earlier copy until this one is complete.
      u.digests[index] = undefined;
      u.received -= length;
    }
    let seen = 0;
    const hash = createHash("sha256");
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        if (seen > length) return cb(new AppError("INVALID_REQUEST", "Chunk is longer than declared."));
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      const stages: NodeJS.ReadWriteStream[] = [];
      // A gzip bomb can't get far: the counter stops it at the declared length.
      if (input.gzip) stages.push(createGunzip({ chunkSize: 64 * 1024 }));
      // Staged data never sits on disk in the clear (TD-022).
      await pipeline([body, ...stages, counter, ctrAt(false, u.key, u.iv, offset), createWriteStream(u.file, { flags: "r+", start: offset })]);
      if (seen !== length) throw new AppError("INVALID_REQUEST", "Chunk ended early. Resend it.");
      const digest = hash.digest();
      if (input.sha256 && (input.sha256.length !== 32 || !timingSafeEqual(input.sha256, digest))) {
        throw new AppError("INVALID_REQUEST", "Chunk checksum didn't match (corrupted on the way). Resend it.");
      }
      if (this.uploads.get(id) !== u || u.state !== "receiving") throw new AppError("CONFLICT", "This upload is no longer accepting data.");
      u.digests[index] = digest;
      u.received += length;
      u.updatedAt = this.now();
      return view(u, false);
    } catch (err) {
      body.destroy();
      if (err instanceof AppError) throw err;
      // Bad gzip data, a dropped connection, etc. The chunk stays missing; the client resends it.
      throw new AppError("INVALID_REQUEST", "The chunk didn't arrive completely. Resend it.");
    } finally {
      u.writing.delete(index);
    }
  }

  /** All chunks received: push to DSM in the background with the user's session, then verify. */
  complete(id: string, owner: string, dsm: DsmSession, push?: (staged: StagedUpload) => Promise<void>): UploadStatus {
    const u = this.get(id, owner);
    if (u.state !== "receiving" || u.writing.size) throw new AppError("CONFLICT", "This upload can't be completed now.");
    if (u.received !== u.size || u.digests.some((d) => !d)) throw new AppError("CONFLICT", `Only ${u.received} of ${u.size} bytes have arrived.`);
    u.state = "pushing";
    u.updatedAt = this.now();
    let md5: string | undefined;
    const open = () => {
      const check = this.verifier(u, (hex) => (md5 = hex));
      return createReadStream(u.file).pipe(ctrAt(true, u.key, u.iv, 0)).pipe(check);
    };
    const staged: StagedUpload = { dest: u.dest, name: u.name, size: u.size, mtime: u.mtime, overwrite: u.overwrite, expectSha256: u.expectSha256, open };
    const p = this.pushGate
      .run(pushWeight(u.size), async () => {
        if (push) {
          await push(staged);
          u.verified = "none"; // encrypted folders check their own data (authenticated encryption)
          return;
        }
        await this.pushPlain(u, dsm, staged, () => md5);
      })
      .then(
        () => {
          u.state = "done";
          this.log.info({ user: u.username, op: "upload", size: u.size, verified: u.verified }, "upload pushed to NAS");
        },
        (err: unknown) => {
          u.state = "error";
          u.error = err instanceof AppError ? { code: err.code, message: err.message } : { code: "INTERNAL", message: "Upload to the NAS failed." };
          this.log.warn({ user: u.username, op: "upload", err: safeErr(err) }, "upload push failed");
        },
      )
      .finally(async () => {
        u.updatedAt = this.now();
        u.key.fill(0);
        await rm(u.file, { force: true });
        this.pending.delete(p);
      });
    this.pending.add(p);
    return view(u, false);
  }

  async abort(id: string, owner: string): Promise<void> {
    const u = this.get(id, owner);
    if (u.state === "pushing" || u.state === "verifying") throw new AppError("CONFLICT", "This upload is already being saved to the NAS.");
    this.uploads.delete(id);
    await rm(u.file, { force: true });
  }

  /** Drop everything belonging to a session (on logout). In-flight pushes finish. */
  async dropOwner(owner: string): Promise<void> {
    await this.drop((u) => u.owner === owner);
  }

  /** Drop everything of an account (sign out everywhere, panic). */
  async dropUser(username: string): Promise<void> {
    await this.drop((u) => u.username === username);
  }

  async sweep(): Promise<void> {
    const t = this.now();
    await this.drop((u) => {
      const stale = u.state === "receiving" && !u.writing.size && t - u.updatedAt > STALE_RECEIVING_MS;
      const old = (u.state === "done" || u.state === "error") && t - u.updatedAt > KEEP_FINISHED_MS;
      return stale || old;
    });
  }

  async settled(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private async drop(match: (u: Upload) => boolean): Promise<void> {
    for (const u of [...this.uploads.values()]) {
      if (!match(u) || u.state === "pushing" || u.state === "verifying") continue;
      this.uploads.delete(u.id);
      u.key.fill(0);
      await rm(u.file, { force: true });
    }
  }

  /**
   * Re-hash each chunk as the staged file streams out (it must match what the
   * browser sent), count bytes for progress, and compute the file's MD5.
   */
  private verifier(u: Upload, onMd5: (hex: string) => void): Transform {
    const md5 = createHash("md5");
    let pos = 0;
    let idx = 0;
    let chunkHash = createHash("sha256");
    u.pushed = 0;
    const endChunk = () => {
      if (!chunkHash.digest().equals(u.digests[idx]!)) throw new AppError("INTERNAL", "The server's temporary copy of this file was damaged. Upload it again.");
      idx++;
      chunkHash = createHash("sha256");
    };
    return new Transform({
      transform(buf: Buffer, _enc, cb) {
        try {
          md5.update(buf);
          let at = 0;
          while (at < buf.length) {
            const boundary = (idx + 1) * u.chunkSize;
            const take = Math.min(buf.length - at, boundary - pos);
            chunkHash.update(buf.subarray(at, at + take));
            at += take;
            pos += take;
            if (pos === boundary) endChunk();
          }
          u.pushed = pos;
          cb(null, buf);
        } catch (e) {
          cb(e as Error);
        }
      },
      flush(cb) {
        try {
          if (pos !== u.size) throw new AppError("INTERNAL", "The server's temporary copy of this file was incomplete. Upload it again.");
          if (pos % u.chunkSize) endChunk();
          onMd5(md5.digest("hex"));
          cb();
        } catch (e) {
          cb(e as Error);
        }
      },
    });
  }

  /** Stream to DSM (retrying if the connection drops), then check the stored copy. */
  private async pushPlain(u: Upload, dsm: DsmSession, staged: StagedUpload, md5: () => string | undefined): Promise<void> {
    const target = `${u.dest}/${u.name}`;
    // DSM can't replace a file conditionally, so check right before writing. A
    // change in the moment between the two would still be overwritten.
    if (u.expectSha256) await this.assertUnchanged(dsm, target, u.expectSha256);
    for (let attempt = 1; ; attempt++) {
      try {
        await this.files.upload(dsm, { ...staged, timeoutMs: this.opts.pushTimeoutMs });
        break;
      } catch (err) {
        const code = err instanceof AppError ? err.code : "";
        // An earlier attempt may have landed even though its reply was lost: accept it if it verifies.
        if (attempt > 1 && code === "CONFLICT" && !u.overwrite && md5()) {
          u.state = "verifying";
          if ((await this.verifyOnNas(u, dsm, target, md5())) !== "mismatch") return;
          throw err;
        }
        if (code !== "DSM_UNREACHABLE" || attempt >= PUSH_ATTEMPTS) throw err;
        this.log.info({ user: u.username, op: "upload", attempt }, "upload push interrupted; retrying");
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    u.state = "verifying";
    u.updatedAt = this.now();
    if ((await this.verifyOnNas(u, dsm, target, md5())) === "mismatch") {
      throw new AppError("INTERNAL", "The copy saved on the NAS doesn't match what you uploaded. Upload it again (choose Replace).");
    }
  }

  /** Reads the NAS copy (a small text file) and fails with CHANGED unless it has this SHA-256. */
  private async assertUnchanged(dsm: DsmSession, target: string, sha256: string): Promise<void> {
    const info = await this.files.getInfo(dsm, target).catch((err: unknown) => {
      throw err instanceof AppError && err.code === "NOT_FOUND" ? changedError(false) : err;
    });
    if (info.isDir || (info.size ?? 0) > EXPECT_MAX_BYTES) throw changedError(true);
    const { body } = await this.files.download(dsm, target);
    const hash = createHash("sha256");
    let seen = 0;
    for await (const part of body as AsyncIterable<Buffer>) {
      seen += part.length;
      if (seen > EXPECT_MAX_BYTES) break; // leaving the loop closes the download
      hash.update(part);
    }
    if (seen > EXPECT_MAX_BYTES || hash.digest("hex") !== sha256) throw changedError(true);
  }

  private async verifyOnNas(u: Upload, dsm: DsmSession, target: string, md5: string | undefined): Promise<"ok" | "mismatch"> {
    const mode = this.opts.verify ?? "md5";
    if (mode === "off") return (u.verified = "none"), "ok";
    if (mode === "md5" && md5) {
      const nas = await this.nasMd5(dsm, target, u.size).catch((err: unknown) => {
        this.log.info({ op: "upload", err: safeErr(err) }, "NAS MD5 unavailable; checking size instead");
        return undefined;
      });
      if (nas) {
        u.verified = "md5";
        return nas === md5 ? "ok" : "mismatch";
      }
    }
    const info = await this.files.getInfo(dsm, target).catch(() => undefined);
    if (!info || info.size === undefined) return (u.verified = "none"), "ok";
    u.verified = "size";
    return info.size === u.size ? "ok" : "mismatch";
  }

  /** Ask DSM for the MD5 of the stored file. Gives up (undefined) if it takes far too long. */
  private async nasMd5(dsm: DsmSession, path: string, size: number): Promise<string | undefined> {
    const task = await this.files.md5Start(dsm, path);
    // A DS223 hashes ~100 MB/s; allow plenty of slack.
    const deadline = this.now() + 60_000 + (size / (10 * 1024 * 1024)) * 1000;
    try {
      while (this.now() < deadline) {
        const st = await this.files.md5Status(dsm, task);
        if (st.finished) return st.md5 && /^[0-9a-f]{32}$/.test(st.md5) ? st.md5 : undefined;
        await new Promise((r) => setTimeout(r, this.opts.verifyPollMs ?? 1000));
      }
      return undefined;
    } finally {
      await this.files.md5Stop(dsm, task);
    }
  }

  private get(id: string, owner: string): Upload {
    const u = this.uploads.get(id);
    if (!u || u.owner !== owner) throw new AppError("NOT_FOUND", "That upload doesn't exist or has expired.");
    return u;
  }
}

function view(u: Upload, withChunks: boolean): UploadStatus {
  const doneChunks = withChunks && u.state === "receiving" ? u.digests.flatMap((d, i) => (d ? [i] : [])) : undefined;
  return {
    id: u.id,
    name: u.name,
    dest: u.dest,
    size: u.size,
    received: u.received,
    pushed: u.pushed,
    state: u.state,
    chunkSize: u.chunkSize,
    ...(doneChunks ? { doneChunks } : {}),
    ...(u.verified ? { verified: u.verified } : {}),
    ...(u.error ? { error: u.error } : {}),
  };
}

function formatBytes(n: number): string {
  const gb = n / 1024 ** 3;
  return gb >= 1 ? `${Math.round(gb * 10) / 10} GB` : `${Math.round(n / 1024 ** 2)} MB`;
}
