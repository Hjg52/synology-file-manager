import { crc32, deflateRawSync } from "node:zlib";
import type { ByteSource } from "../../api/client";
import { Zip } from "./zip";

/** TEST ONLY: writes small zips, including deliberately wrong ones. */
export interface TestEntry {
  name: string;
  data: string | Uint8Array;
  store?: boolean;
  encrypted?: boolean;
  /** Size to claim instead of the real one. */
  claim?: number;
}

export function makeZip(entries: TestEntry[], prefix = 0): Uint8Array<ArrayBuffer> {
  const parts: Buffer[] = [Buffer.alloc(prefix)];
  const dir: Buffer[] = [];
  let at = 0;
  for (const e of entries) {
    const raw = Buffer.from(e.data as Uint8Array);
    const body = e.store ? raw : deflateRawSync(raw);
    const name = Buffer.from(e.name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800 | (e.encrypted ? 1 : 0), 2);
    common.writeUInt16LE(e.store ? 0 : 8, 4);
    common.writeUInt16LE((10 << 11) | (30 << 5), 6);
    common.writeUInt16LE(((2026 - 1980) << 9) | (3 << 5) | 14, 8);
    common.writeUInt32LE(crc32(raw), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(e.claim ?? raw.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, name, body]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    dir.push(Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 0]), common, tail, name]));
    parts.push(local);
    at += local.length;
  }
  const directory = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...parts, directory, end]));
}

export function sourceOf(b: Uint8Array<ArrayBuffer>): ByteSource & { bytesRead: number } {
  const s = {
    size: b.length,
    bytesRead: 0,
    read: async (start: number, end: number) => {
      const out = b.subarray(start, Math.min(end, b.length));
      s.bytesRead += out.length;
      return out;
    },
  };
  return s;
}

export const openZip = (files: Record<string, string>) => Zip.open(sourceOf(makeZip(Object.entries(files).map(([name, data]) => ({ name, data })))));
