import type { ByteSource } from "../../api/client";

/**
 * Minimal read-only zip reader for previews (TD-042).
 *
 * Everything in a zip is untrusted. The directory and every inflated entry
 * have hard caps that count real output bytes, never the sizes the file
 * claims, so a "zip bomb" stops early. Nothing is ever written anywhere:
 * entry names are only labels and lookup keys, never file paths.
 */

/** An error whose message is meant for the person looking at the file. */
export class DocError extends Error {}

export interface ZipEntry {
  name: string;
  isDir: boolean;
  /** Sizes as the zip states them; for display only. */
  size: number;
  packed: number;
  modified: Date | null;
  encrypted: boolean;
  method: number;
  offset: number;
}

const MAX_DIRECTORY = 32 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const MAX_ENTRY = 48 * 1024 * 1024;
/** Per opened document, over all entries read. */
const MAX_TOTAL = 512 * 1024 * 1024;

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

function u64(v: DataView, at: number): number {
  const n = v.getBigUint64(at, true);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new DocError("This file is damaged.");
  return Number(n);
}

/** Zip names are UTF-8 when flagged; otherwise try UTF-8 before a legacy code page. */
function decodeName(b: Uint8Array): string {
  let s: string;
  try {
    s = new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    s = new TextDecoder("windows-1252").decode(b);
  }
  return s.replace(/\\/g, "/");
}

function dosDate(date: number, time: number): Date | null {
  const month = (date >> 5) & 15;
  const day = date & 31;
  if (!month || !day) return null;
  return new Date(1980 + (date >> 9), month - 1, day, time >> 11, (time >> 5) & 63, (time & 31) * 2);
}

export class Zip {
  private readonly byName = new Map<string, ZipEntry>();
  private spent = 0;

  private constructor(
    private readonly src: ByteSource,
    readonly entries: ZipEntry[],
  ) {
    for (const e of entries) if (!this.byName.has(e.name)) this.byName.set(e.name, e);
  }

  static async open(src: ByteSource): Promise<Zip> {
    const tailStart = Math.max(0, src.size - 65_557);
    const tail = await src.read(tailStart, src.size);
    const tv = view(tail);
    let at = tail.length - 22;
    while (at >= 0 && tv.getUint32(at, true) !== 0x06054b50) at--;
    if (at < 0) {
      const head = await src.read(0, 8);
      // Password-protected Office files are not zips but an "OLE" wrapper.
      if (head.length === 8 && view(head).getUint32(0) === 0xd0cf11e0) throw new DocError("This file is password-protected or in an older Office format.");
      throw new DocError("This file is damaged or isn't what its name says.");
    }
    let count = tv.getUint16(at + 10, true);
    let size = tv.getUint32(at + 12, true);
    let offset = tv.getUint32(at + 16, true);
    let directoryEnd = tailStart + at;
    if ((count === 0xffff || size === 0xffffffff || offset === 0xffffffff) && at >= 20 && tv.getUint32(at - 20, true) === 0x07064b50) {
      const recordAt = u64(tv, at - 20 + 8);
      const record = await src.read(recordAt, recordAt + 56);
      const rv = view(record);
      if (record.length < 56 || rv.getUint32(0, true) !== 0x06064b50) throw new DocError("This file is damaged.");
      count = u64(rv, 32);
      size = u64(rv, 40);
      offset = u64(rv, 48);
      directoryEnd = recordAt;
    }
    if (size > MAX_DIRECTORY || count > MAX_ENTRIES) throw new DocError("This archive has too many files to list here.");
    // Data in front of the zip (self-extracting archives) shifts every offset.
    const shift = directoryEnd - size - offset;
    if (shift < 0) throw new DocError("This file is damaged.");
    const dir = await src.read(offset + shift, offset + shift + size);
    const dv = view(dir);
    const entries: ZipEntry[] = [];
    let p = 0;
    while (p + 46 <= dir.length && entries.length < MAX_ENTRIES && dv.getUint32(p, true) === 0x02014b50) {
      const flags = dv.getUint16(p + 8, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const next = p + 46 + nameLen + extraLen + dv.getUint16(p + 32, true);
      if (next > dir.length) break;
      let packed = dv.getUint32(p + 20, true);
      let full = dv.getUint32(p + 24, true);
      let local = dv.getUint32(p + 42, true);
      // Zip64 extra field: 8-byte values for whichever fields overflowed.
      for (let x = p + 46 + nameLen; x + 4 <= p + 46 + nameLen + extraLen; ) {
        const id = dv.getUint16(x, true);
        const end = Math.min(x + 4 + dv.getUint16(x + 2, true), p + 46 + nameLen + extraLen);
        if (id === 1) {
          let q = x + 4;
          const take = (now: number) => (now === 0xffffffff && q + 8 <= end ? ((q += 8), u64(dv, q - 8)) : now);
          full = take(full);
          packed = take(packed);
          local = take(local);
        }
        x = end;
      }
      const name = decodeName(dir.subarray(p + 46, p + 46 + nameLen));
      entries.push({
        name,
        isDir: name.endsWith("/"),
        size: full,
        packed,
        modified: dosDate(dv.getUint16(p + 14, true), dv.getUint16(p + 12, true)),
        encrypted: (flags & 1) !== 0,
        method: dv.getUint16(p + 10, true),
        offset: local + shift,
      });
      p = next;
    }
    if (entries.length === 0 && count > 0) throw new DocError("This file is damaged.");
    return new Zip(src, entries);
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  /**
   * One entry, inflated in memory. With `partial`, stops at `max` bytes and
   * returns what it has; otherwise going over `max` is an error.
   */
  async read(name: string, { max = MAX_ENTRY, partial = false } = {}): Promise<Uint8Array<ArrayBuffer> | null> {
    const e = this.byName.get(name);
    if (!e || e.isDir) return null;
    if (e.encrypted) throw new DocError("This file is password-protected.");
    if (e.method !== 0 && e.method !== 8) throw new DocError("This file uses a compression method that can't be shown here.");
    if (e.packed > MAX_ENTRY && !partial) throw new DocError("This file is too big to preview.");
    const guess = 30 + name.length * 3 + 512;
    let raw = await this.src.read(e.offset, e.offset + guess + Math.min(e.packed, MAX_ENTRY));
    if (raw.length < 30 || view(raw).getUint32(0, true) !== 0x04034b50) throw new DocError("This file is damaged.");
    const start = 30 + view(raw).getUint16(26, true) + view(raw).getUint16(28, true);
    const length = Math.min(e.packed, MAX_ENTRY);
    if (start + length > raw.length) raw = await this.src.read(e.offset, e.offset + start + length);
    const data = raw.subarray(start, start + length);
    if (data.length < length) throw new DocError("This file is damaged.");
    const cap = Math.min(max, MAX_TOTAL - this.spent);
    const out = e.method === 0 ? stored(data, cap, partial) : await inflate(data, cap, partial);
    this.spent += out.length;
    return out;
  }
}

function stored(data: Uint8Array<ArrayBuffer>, cap: number, partial: boolean): Uint8Array<ArrayBuffer> {
  if (data.length > cap && !partial) throw new DocError("This file is too big to preview.");
  return data.subarray(0, cap);
}

async function inflate(data: Uint8Array<ArrayBuffer>, cap: number, partial: boolean): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  // Errors surface on the reading side; these promises only need a handler.
  writer.write(data).catch(() => undefined);
  writer.close().catch(() => undefined);
  const reader = stream.readable.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
      if (size > cap) {
        void reader.cancel().catch(() => undefined);
        if (!partial) throw new DocError("This file is too big to preview.");
        break;
      }
    }
  } catch (e) {
    throw e instanceof DocError ? e : new DocError("This file is damaged.");
  }
  const out = new Uint8Array(Math.min(size, cap));
  let at = 0;
  for (const p of parts) {
    const piece = p.subarray(0, out.length - at);
    out.set(piece, at);
    at += piece.length;
  }
  return out;
}

/** Only real raster pictures are shown; the type comes from the bytes, never the name. SVG and EMF are left out. */
export function rasterType(b: Uint8Array): string | null {
  const starts = (...sig: number[]) => sig.every((x, i) => b[i] === x);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && b[8] === 0x57 && b[9] === 0x45) return "image/webp";
  if (starts(0x42, 0x4d)) return "image/bmp";
  return null;
}
