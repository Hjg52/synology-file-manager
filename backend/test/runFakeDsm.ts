/**
 * TEST/DEV ONLY: run the fake DSM on 127.0.0.1 so the UI can be exercised
 * without a NAS. Never shipped in the Docker image. Data shown is fixture data.
 */
import { deflateSync } from "node:zlib";
import { FakeDsm } from "./fakeDsm.js";

/** Generate a small gradient PNG so thumbnails/viewer have something to show. */
function png(w: number, h: number, hue: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = (hue + x / 3) % 256;
      raw[o + 1] = (120 + y / 2) % 256;
      raw[o + 2] = (200 - x / 4 + y / 5) % 256;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const d = new FakeDsm();
const photo = png(480, 320, 30);
const heic = png(320, 480, 140);
d.assetFor = (p) => (p.endsWith("photo.jpg") ? photo : p.endsWith(".heic") ? heic : undefined);
await d.start();
console.log(`[fake-dsm] TEST FIXTURE listening at ${d.url} (users: alice/alice-pw, bob/bob-pw, carol/carol-pw + OTP 123456)`);
