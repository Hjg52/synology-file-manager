import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, rm, statfs, truncate } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Logger } from "pino";
import { AppError } from "../errors.js";
import { Semaphore } from "../security/media.js";
import type { DsmSession } from "../synology/client.js";
import { safeErr } from "../synology/client.js";
import type { FileStation } from "../synology/filestation.js";

/**
 * Chunked uploads, staged on the app's data volume, then pushed to DSM.
 *
 * Why stage: Cloudflare limits a single request body to 100 MB on the free
 * plan, but File Station's Upload API takes one request per file. The browser
 * sends the file in chunks (resumable: each chunk names its offset); when the
 * last chunk arrives we stream the staged file to DSM with the user's own
 * session, and delete it. DSM decides whether the user may write there; the
 * staging area is never served back to anyone and is wiped on start-up.
 */

export const CHUNK_MAX_BYTES = 64 * 1024 * 1024;
const FREE_SPACE_HEADROOM = 512 * 1024 * 1024;
const MAX_ACTIVE_PER_SESSION = 8;
const STALE_RECEIVING_MS = 6 * 3_600_000;
const KEEP_FINISHED_MS = 30 * 60_000;

export type UploadState = "receiving" | "pushing" | "done" | "error";

interface Upload {
  id: string;
  owner: string;
  username: string;
  dest: string;
  name: string;
  size: number;
  mtime?: number;
  overwrite: boolean;
  received: number;
  state: UploadState;
  error?: { code: string; message: string };
  file: string;
  /** Staged bytes are AES-256-CTR encrypted under this per-upload key, held only in memory. */
  key: Buffer;
  iv: Buffer;
  busy: boolean;
  updatedAt: number;
}

/** What a custom push (e.g. into an encrypted folder) receives. */
export interface StagedUpload {
  dest: string;
  name: string;
  size: number;
  mtime?: number;
  overwrite: boolean;
  /** Opens the staged plaintext (decrypted on the fly). */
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
  state: UploadState;
  error?: { code: string; message: string };
}

export interface UploadOptions {
  dir: string;
  maxBytes: number;
  pushTimeoutMs: number;
  pushConcurrency?: number;
  now?: () => number;
}

export class UploadManager {
  private readonly uploads = new Map<string, Upload>();
  private readonly pushGate: Semaphore;
  private readonly now: () => number;
  private readonly log: Logger;
  /** Resolves when all in-flight pushes settle (tests). */
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly files: FileStation,
    logger: Logger,
    private readonly opts: UploadOptions,
  ) {
    this.pushGate = new Semaphore(opts.pushConcurrency ?? 2);
    this.now = opts.now ?? Date.now;
    this.log = logger.child({ module: "uploads" });
  }

  /** Wipe leftovers from a previous run. */
  async init(): Promise<void> {
    await mkdir(this.opts.dir, { recursive: true });
    for (const f of await readdir(this.opts.dir)) await rm(join(this.opts.dir, f), { force: true, recursive: true });
  }

  async create(owner: string, username: string, input: { dest: string; name: string; size: number; mtime?: number; overwrite: boolean }): Promise<UploadStatus> {
    if (input.size > this.opts.maxBytes) {
      throw new AppError("INVALID_REQUEST", `Files larger than ${formatBytes(this.opts.maxBytes)} can't be uploaded here.`);
    }
    const active = [...this.uploads.values()].filter((u) => u.owner === owner && (u.state === "receiving" || u.state === "pushing"));
    if (active.length >= MAX_ACTIVE_PER_SESSION) throw new AppError("BUSY", "Too many uploads in progress. Wait for some to finish.");
    const reserved = [...this.uploads.values()].filter((u) => u.state === "receiving" || u.state === "pushing").reduce((n, u) => n + (u.size - u.received), 0);
    const fs = await statfs(this.opts.dir);
    const free = Number(fs.bavail) * Number(fs.bsize);
    if (free - reserved - input.size < FREE_SPACE_HEADROOM) {
      throw new AppError("BUSY", "The server doesn't have enough temporary space for this upload right now.");
    }
    const id = randomBytes(16).toString("base64url");
    const file = join(this.opts.dir, id);
    await (await open(file, "wx", 0o600)).close();
    const u: Upload = { id, owner, username, ...input, received: 0, state: "receiving", file, key: randomBytes(32), iv: randomBytes(16), busy: false, updatedAt: this.now() };
    this.uploads.set(id, u);
    return view(u);
  }

  status(id: string, owner: string): UploadStatus {
    return view(this.get(id, owner));
  }

  /** Append one chunk. Chunks must arrive in order; a failed chunk can be resent at the same offset. */
  async writeChunk(id: string, owner: string, offset: number, length: number, body: Readable): Promise<UploadStatus> {
    const u = this.get(id, owner);
    if (u.state !== "receiving") throw new AppError("CONFLICT", "This upload is no longer accepting data.");
    if (u.busy) throw new AppError("CONFLICT", "A chunk for this upload is already being written.");
    if (offset !== u.received) throw new AppError("CONFLICT", `Expected data at offset ${u.received}.`);
    if (!Number.isSafeInteger(length) || length <= 0 || length > CHUNK_MAX_BYTES || offset + length > u.size) {
      throw new AppError("INVALID_REQUEST", "Invalid chunk length.");
    }
    u.busy = true;
    let seen = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        if (seen > length) return cb(new AppError("INVALID_REQUEST", "Chunk is longer than declared."));
        cb(null, chunk);
      },
    });
    try {
      // Staged data never sits on disk in the clear (TD-022).
      await pipeline(body, counter, ctrAt(false, u.key, u.iv, offset), createWriteStream(u.file, { flags: "a" }));
      if (seen !== length) throw new AppError("INVALID_REQUEST", "Chunk ended early. Resend it.");
      u.received += length;
      u.updatedAt = this.now();
      return view(u);
    } catch (err) {
      // Roll back to the last good offset so the client can resend the chunk.
      await truncate(u.file, u.received).catch(() => undefined);
      if (err instanceof AppError) throw err;
      throw new AppError("INVALID_REQUEST", "The chunk didn't arrive completely. Resend it.");
    } finally {
      u.busy = false;
    }
  }

  /** All bytes received: push to DSM in the background with the user's session. */
  complete(id: string, owner: string, dsm: DsmSession, push?: (staged: StagedUpload) => Promise<void>): UploadStatus {
    const u = this.get(id, owner);
    if (u.state !== "receiving" || u.busy) throw new AppError("CONFLICT", "This upload can't be completed now.");
    if (u.received !== u.size) throw new AppError("CONFLICT", `Only ${u.received} of ${u.size} bytes have arrived.`);
    u.state = "pushing";
    u.updatedAt = this.now();
    const open = () => createReadStream(u.file).pipe(ctrAt(true, u.key, u.iv, 0));
    const staged: StagedUpload = { dest: u.dest, name: u.name, size: u.size, mtime: u.mtime, overwrite: u.overwrite, open };
    const p = this.pushGate
      .run(() => (push ? push(staged) : this.files.upload(dsm, { ...staged, timeoutMs: this.opts.pushTimeoutMs })))
      .then(
        () => {
          u.state = "done";
          this.log.info({ user: u.username, op: "upload", size: u.size }, "upload pushed to NAS");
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
    return view(u);
  }

  async abort(id: string, owner: string): Promise<void> {
    const u = this.get(id, owner);
    if (u.state === "pushing") throw new AppError("CONFLICT", "This upload is already being saved to the NAS.");
    this.uploads.delete(id);
    await rm(u.file, { force: true });
  }

  /** Drop everything belonging to a session (on logout). In-flight pushes finish. */
  async dropOwner(owner: string): Promise<void> {
    for (const u of [...this.uploads.values()]) {
      if (u.owner !== owner || u.state === "pushing") continue;
      this.uploads.delete(u.id);
      await rm(u.file, { force: true });
    }
  }

  async sweep(): Promise<void> {
    const t = this.now();
    for (const u of [...this.uploads.values()]) {
      const stale = u.state === "receiving" && !u.busy && t - u.updatedAt > STALE_RECEIVING_MS;
      const old = (u.state === "done" || u.state === "error") && t - u.updatedAt > KEEP_FINISHED_MS;
      if (stale || old) {
        this.uploads.delete(u.id);
        await rm(u.file, { force: true });
      }
    }
  }

  async settled(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private get(id: string, owner: string): Upload {
    const u = this.uploads.get(id);
    if (!u || u.owner !== owner) throw new AppError("NOT_FOUND", "That upload doesn't exist or has expired.");
    return u;
  }
}

function view(u: Upload): UploadStatus {
  return { id: u.id, name: u.name, dest: u.dest, size: u.size, received: u.received, state: u.state, ...(u.error ? { error: u.error } : {}) };
}

function formatBytes(n: number): string {
  const gb = n / 1024 ** 3;
  return gb >= 1 ? `${Math.round(gb * 10) / 10} GB` : `${Math.round(n / 1024 ** 2)} MB`;
}
