import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";

/**
 * On-NAS format of encrypted folders ("vaults"), version 1. Kept dependency
 * free so scripts/decrypt-vault.mjs can implement the same format standalone.
 *
 *   .sfm-vault          JSON header: scrypt salt/params + the folder key (FK)
 *                       wrapped with AES-256-GCM under scrypt(password).
 *   .sfm-index-a / -b   the encrypted index (names, folders, sizes, hashes),
 *                       two slots with a generation number so a crash while
 *                       saving never loses the previous good copy.
 *   <24 hex>.sfm        one encrypted file each.
 *
 * File format: "SFMENC01" (8 bytes) + 16-byte random file nonce, then the
 * plaintext in 64 KiB chunks, each sealed with AES-256-GCM (16-byte tag).
 * Per-file key = HKDF-SHA256(FK, salt = file nonce, info "sfm-file-v1").
 * Chunk i: IV = 4 zero bytes + uint64be(i); AAD = header + uint64be(i) + final
 * flag (1 on the last chunk). Reordering, truncating or extending a file, or
 * swapping chunks between files, fails authentication. An empty file is one
 * empty final chunk. Chunks are independent, so any byte range can be read
 * without decrypting the whole file (video seeking).
 */

export const MAGIC = Buffer.from("SFMENC01", "ascii");
export const HEADER_LEN = MAGIC.length + 16;
export const CHUNK = 64 * 1024;
export const TAG = 16;
export const VAULT_HEADER = ".sfm-vault";
export const INDEX_SLOTS = [".sfm-index-a", ".sfm-index-b"] as const;
export const BLOB_RE = /^[0-9a-f]{24}\.sfm$/;
/** Names the app manages inside a vault; never shown, never treated as user files. */
export const isVaultInternal = (name: string) => name === VAULT_HEADER || (INDEX_SLOTS as readonly string[]).includes(name) || BLOB_RE.test(name);

/** scrypt N=2^15, r=8: 32 MiB, ~0.3 s on a DS223. Stored in the header so it can change later. */
export const KDF = { N: 2 ** 15, r: 8, p: 1 };

export const newBlobId = () => randomBytes(12).toString("hex");

export function chunkCount(plainSize: number): number {
  return Math.max(1, Math.ceil(plainSize / CHUNK));
}

export function cipherSize(plainSize: number): number {
  return HEADER_LEN + plainSize + chunkCount(plainSize) * TAG;
}

function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

function fileKey(fk: Buffer, nonce: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", fk, nonce, Buffer.from("sfm-file-v1"), 32));
}

function chunkIv(i: number): Buffer {
  return Buffer.concat([Buffer.alloc(4), u64(i)]);
}

function chunkAad(header: Buffer, i: number, final: boolean): Buffer {
  return Buffer.concat([header, u64(i), Buffer.from([final ? 1 : 0])]);
}

/**
 * Streams plaintext in, ciphertext out. `size` must be the exact plaintext
 * length (it decides which chunk is final). Also computes the plaintext
 * SHA-256, available from `sha256()` once the stream has ended.
 */
export class EncryptStream extends Transform {
  private readonly header: Buffer;
  private readonly key: Buffer;
  private buf: Buffer[] = [];
  private buffered = 0;
  private index = 0;
  private seen = 0;
  private readonly total: number;
  private readonly hash = createHash("sha256");
  private digest: string | null = null;

  constructor(
    fk: Buffer,
    private readonly size: number,
  ) {
    super();
    const nonce = randomBytes(16);
    this.header = Buffer.concat([MAGIC, nonce]);
    this.key = fileKey(fk, nonce);
    this.total = chunkCount(size);
    this.push(this.header);
  }

  private seal(plain: Buffer): void {
    const final = this.index === this.total - 1;
    const c = createCipheriv("aes-256-gcm", this.key, chunkIv(this.index));
    c.setAAD(chunkAad(this.header, this.index, final));
    this.push(Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]));
    this.index++;
  }

  override _transform(data: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.seen += data.length;
    if (this.seen > this.size) return cb(new Error("File is longer than expected."));
    this.hash.update(data);
    this.buf.push(data);
    this.buffered += data.length;
    while (this.buffered >= CHUNK && this.index < this.total - 1) {
      const all = Buffer.concat(this.buf);
      this.seal(all.subarray(0, CHUNK));
      const rest = all.subarray(CHUNK);
      this.buf = rest.length ? [rest] : [];
      this.buffered = rest.length;
    }
    cb();
  }

  override _flush(cb: TransformCallback): void {
    if (this.seen !== this.size) return cb(new Error("File is shorter than expected."));
    this.seal(Buffer.concat(this.buf));
    this.buf = [];
    this.digest = this.hash.digest("hex");
    cb();
  }

  sha256(): string {
    if (!this.digest) throw new Error("Stream not finished.");
    return this.digest;
  }
}

/** Ciphertext byte range needed to return plaintext bytes [start, end]. */
export function cipherRange(plainSize: number, start: number, end: number) {
  const first = Math.floor(start / CHUNK);
  const last = Math.floor(end / CHUNK);
  return {
    first,
    last,
    from: HEADER_LEN + first * (CHUNK + TAG),
    to: Math.min(HEADER_LEN + (last + 1) * (CHUNK + TAG), cipherSize(plainSize)) - 1,
  };
}

/**
 * Streams ciphertext in (from the file start, or from `fromChunk` when a
 * range was fetched; the header is fetched separately then), plaintext out,
 * trimmed to [skip, skip+take). Every chunk is authenticated before any of
 * its bytes are released.
 */
export class DecryptStream extends Transform {
  private header: Buffer | null;
  private key: Buffer | null = null;
  private pending: Buffer = Buffer.alloc(0);
  private index: number;
  private readonly total: number;
  private skipBytes: number;
  private remaining: number;
  /** Last chunk that must arrive, so a cut-short file is an error, not a short read. */
  private readonly endChunk: number;
  private readonly hash = createHash("sha256");
  private digest: string | null = null;

  constructor(
    private readonly fk: Buffer,
    plainSize: number,
    opts: { header?: Buffer; fromChunk?: number; skip?: number; take?: number } = {},
  ) {
    super();
    this.total = chunkCount(plainSize);
    this.index = opts.fromChunk ?? 0;
    this.header = null;
    if (opts.header) this.setHeader(opts.header);
    this.skipBytes = opts.skip ?? 0;
    this.remaining = opts.take ?? plainSize;
    this.endChunk = this.remaining === 0 && this.index === 0 ? 0 : Math.floor((this.index * CHUNK + this.skipBytes + Math.max(this.remaining, 1) - 1) / CHUNK);
  }

  private setHeader(h: Buffer): void {
    if (h.length !== HEADER_LEN || !h.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Not an encrypted file (bad header).");
    this.header = h;
    this.key = fileKey(this.fk, h.subarray(MAGIC.length));
  }

  private open(sealed: Buffer): void {
    if (this.index >= this.total) throw new Error("Encrypted file is longer than expected.");
    const final = this.index === this.total - 1;
    const d = createDecipheriv("aes-256-gcm", this.key!, chunkIv(this.index));
    d.setAAD(chunkAad(this.header!, this.index, final));
    d.setAuthTag(sealed.subarray(sealed.length - TAG));
    let plain = Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
    this.index++;
    this.hash.update(plain);
    if (this.skipBytes) {
      const s = Math.min(this.skipBytes, plain.length);
      plain = plain.subarray(s);
      this.skipBytes -= s;
    }
    if (plain.length > this.remaining) plain = plain.subarray(0, this.remaining);
    this.remaining -= plain.length;
    if (plain.length) this.push(plain);
  }

  override _transform(data: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      this.pending = this.pending.length ? Buffer.concat([this.pending, data]) : data;
      if (!this.header) {
        if (this.pending.length < HEADER_LEN) return cb();
        this.setHeader(Buffer.from(this.pending.subarray(0, HEADER_LEN)));
        this.pending = this.pending.subarray(HEADER_LEN);
      }
      // Keep the last (possibly final, possibly short) chunk until flush.
      while (this.pending.length > CHUNK + TAG) {
        this.open(this.pending.subarray(0, CHUNK + TAG));
        this.pending = this.pending.subarray(CHUNK + TAG);
      }
      cb();
    } catch {
      cb(new Error("The encrypted file is damaged or the key is wrong."));
    }
  }

  override _flush(cb: TransformCallback): void {
    try {
      if (!this.header) throw new Error("short");
      if (this.pending.length) this.open(this.pending);
      this.pending = Buffer.alloc(0);
      if (this.index <= this.endChunk) throw new Error("short");
      this.digest = this.hash.digest("hex");
      cb();
    } catch {
      cb(new Error("The encrypted file is damaged or the key is wrong."));
    }
  }

  /** SHA-256 of everything decrypted (whole file when read from the start). */
  sha256(): string {
    if (!this.digest) throw new Error("Stream not finished.");
    return this.digest;
  }
}

// --- Folder key wrapping (the .sfm-vault header) ---------------------------

export interface VaultHeader {
  format: "sfm-vault";
  v: 1;
  id: string;
  kdf: { alg: "scrypt"; N: number; r: number; p: number; salt: string };
  /** base64url(iv 12 | ciphertext 32 | tag 16) of the folder key. */
  key: string;
}

const scrypt = (pw: string, salt: Buffer, opts: { N: number; r: number; p: number }) =>
  new Promise<Buffer>((res, rej) => scryptCb(pw.normalize("NFC"), salt, 32, { ...opts, maxmem: 128 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));

export async function wrapKey(fk: Buffer, password: string, id: string): Promise<VaultHeader> {
  const salt = randomBytes(16);
  const kek = await scrypt(password, salt, KDF);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", kek, iv);
  c.setAAD(Buffer.from(`sfm-vault-key-v1:${id}`));
  const ct = Buffer.concat([c.update(fk), c.final(), c.getAuthTag()]);
  return { format: "sfm-vault", v: 1, id, kdf: { alg: "scrypt", ...KDF, salt: salt.toString("base64url") }, key: Buffer.concat([iv, ct]).toString("base64url") };
}

/** Returns the folder key, or null for a wrong password. */
export async function unwrapKey(h: VaultHeader, password: string): Promise<Buffer | null> {
  if (h.format !== "sfm-vault" || h.v !== 1 || h.kdf.alg !== "scrypt") throw new Error("Unknown encrypted-folder format.");
  const { N, r, p } = h.kdf;
  if (!(N >= 2 ** 14 && N <= 2 ** 20 && r >= 1 && r <= 32 && p >= 1 && p <= 4)) throw new Error("Unsupported key settings.");
  const kek = await scrypt(password, Buffer.from(h.kdf.salt, "base64url"), { N, r, p });
  const raw = Buffer.from(h.key, "base64url");
  try {
    const d = createDecipheriv("aes-256-gcm", kek, raw.subarray(0, 12));
    d.setAAD(Buffer.from(`sfm-vault-key-v1:${h.id}`));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]);
  } catch {
    return null;
  }
}

// --- Index ---------------------------------------------------------------------

export interface IndexEntry {
  /** Path inside the folder, "/"-separated, no leading slash. */
  path: string;
  dir: boolean;
  /** Blob id (files only). */
  id?: string;
  size?: number;
  mtime?: number;
  sha256?: string;
  /** Encrypted from a file that was in the folder (not uploaded later); the original may still exist. */
  original?: boolean;
}

export type VaultState = "encrypting" | "copies" | "encrypted" | "decrypting";

export interface VaultIndex {
  v: 1;
  gen: number;
  state: VaultState;
  entries: IndexEntry[];
}

function indexKey(fk: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", fk, Buffer.alloc(0), Buffer.from("sfm-index-v1"), 32));
}

export function sealIndex(fk: Buffer, idx: VaultIndex, vaultId: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", indexKey(fk), iv);
  c.setAAD(Buffer.from(`sfm-index-v1:${vaultId}`));
  const ct = Buffer.concat([c.update(JSON.stringify(idx), "utf8"), c.final()]);
  return Buffer.concat([Buffer.from("SFMIDX01"), iv, ct, c.getAuthTag()]);
}

export function openIndex(fk: Buffer, data: Buffer, vaultId: string): VaultIndex | null {
  if (data.length < 8 + 12 + 16 || data.subarray(0, 8).toString("ascii") !== "SFMIDX01") return null;
  try {
    const d = createDecipheriv("aes-256-gcm", indexKey(fk), data.subarray(8, 20));
    d.setAAD(Buffer.from(`sfm-index-v1:${vaultId}`));
    d.setAuthTag(data.subarray(data.length - 16));
    const json = Buffer.concat([d.update(data.subarray(20, data.length - 16)), d.final()]).toString("utf8");
    const idx = JSON.parse(json) as VaultIndex;
    return idx.v === 1 && Array.isArray(idx.entries) ? idx : null;
  } catch {
    return null;
  }
}

export const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
