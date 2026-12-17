import { ApiError, type ChunkBody } from "../api/client";

/**
 * Building blocks for efficient uploads (TD-035): chunk planning, per-chunk
 * SHA-256, optional gzip for compressible files, retry policy and a speed
 * estimate for progress. Kept free of React so it can be tested on its own.
 */

/** Chunks of one file in flight at once. */
export const CHUNKS_PER_FILE = 3;
/** Files uploading at once. */
export const FILES_AT_ONCE = 2;
/** Attempts per chunk before the upload is marked failed (it can still be resumed with Retry). */
export const CHUNK_ATTEMPTS = 8;

/** Chunk indexes still to send, in order. */
export function chunksToSend(size: number, chunkSize: number, done: readonly number[] = []): number[] {
  const have = new Set(done);
  const n = Math.ceil(size / chunkSize);
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (!have.has(i)) out.push(i);
  return out;
}

/**
 * File types whose bytes usually shrink a lot under gzip. Photos, videos,
 * music, archives, PDFs and Office files are already compressed: sending them
 * through gzip only costs battery.
 */
const COMPRESSIBLE = new Set(
  ("txt csv tsv json jsonl ndjson xml html htm css js mjs ts md markdown log svg sql yaml yml toml ini conf cfg env properties srt vtt ics vcf eml mbox rtf tex bib " +
    "bmp tif tiff wav aif aiff psd ai eps ps doc xls ppt dwg dxf obj stl ply gcode tar iso vmdk vhd db sqlite ipynb").split(" "),
);

export function isCompressible(name: string): boolean {
  const i = name.lastIndexOf(".");
  return i > 0 && COMPRESSIBLE.has(name.slice(i + 1).toLowerCase());
}

export const canGzip = () => typeof CompressionStream !== "undefined";
export const canHash = () => typeof crypto !== "undefined" && Boolean(crypto.subtle);

async function gzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Response(bytes).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function toBase64(buf: ArrayBuffer): string {
  let s = "";
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s);
}

/**
 * Read one chunk, hash it and (when worthwhile) compress it. Only one chunk's
 * bytes are in memory at a time per slot; the file itself is never read whole.
 */
export async function prepareChunk(blob: Blob, opts: { tryGzip: boolean }): Promise<ChunkBody & { saved: number }> {
  if (!canHash() && !opts.tryGzip) return { data: blob, length: blob.size, saved: 0 };
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const sha256 = canHash() ? toBase64(await crypto.subtle.digest("SHA-256", bytes)) : undefined;
  if (opts.tryGzip && bytes.length > 4096) {
    const packed = await gzip(bytes);
    // Only worth it if it saves at least a tenth.
    if (packed.length < bytes.length * 0.9) return { data: packed, length: bytes.length, sha256, gzip: true, saved: bytes.length - packed.length };
  }
  return { data: bytes, length: bytes.length, sha256, saved: 0 };
}

/** Whether a failed chunk is worth sending again. */
export function isRetryable(e: unknown): boolean {
  if ((e as Error)?.name === "AbortError") return false;
  if (!(e instanceof ApiError)) return true;
  if (e.status === 0 || e.status >= 500 || e.status === 408 || e.status === 429) return true;
  // 409: that chunk is still being written (an earlier attempt). 400: arrived damaged or incomplete.
  return (e.status === 409 && e.code === "CONFLICT") || (e.status === 400 && e.code === "INVALID_REQUEST");
}

/** Exponential backoff with jitter: ~1s, 2s, 4s ... capped at 30s. */
export function backoffMs(attempt: number, random = Math.random): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.5 + random() / 2));
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", stop, { once: true });
  });

/** If the device is offline, wait until it's back (or the upload is cancelled). */
export function waitOnline(signal?: AbortSignal): Promise<void> {
  if (typeof navigator === "undefined" || navigator.onLine !== false) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => {
      window.removeEventListener("online", done);
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    const stop = () => {
      window.removeEventListener("online", done);
      reject(new DOMException("Aborted", "AbortError"));
    };
    window.addEventListener("online", done);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Smoothed transfer rate (bytes/s) from (time, bytes) samples. */
export class RateMeter {
  private last: { t: number; bytes: number } | null = null;
  private ema = 0;
  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Feed the running total; returns bytes/s (0 until there's enough to say). */
  sample(bytes: number): number {
    const t = this.now();
    if (!this.last) {
      this.last = { t, bytes };
      return 0;
    }
    const dt = (t - this.last.t) / 1000;
    if (dt < 0.5) return this.ema;
    const r = Math.max(0, (bytes - this.last.bytes) / dt);
    this.ema = this.ema ? this.ema * 0.7 + r * 0.3 : r;
    this.last = { t, bytes };
    return this.ema;
  }
}

/** "4 min left", "about 1 h left"; empty when unknown. */
export function formatEta(remaining: number, rate: number): string {
  if (!rate || remaining <= 0) return "";
  const s = remaining / rate;
  if (s < 10) return "a few seconds left";
  if (s < 60) return `${Math.round(s / 5) * 5} s left`;
  if (s < 3600) return `${Math.round(s / 60)} min left`;
  return `about ${Math.round((s / 3600) * 10) / 10} h left`;
}
