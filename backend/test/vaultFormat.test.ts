import { describe, expect, it } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { buffer } from "node:stream/consumers";
import {
  CHUNK, DecryptStream, EncryptStream, HEADER_LEN, cipherRange, cipherSize, openIndex, sealIndex, unwrapKey, wrapKey,
} from "../src/vault/format.js";

const fk = randomBytes(32);
const enc = async (plain: Buffer) => {
  const e = new EncryptStream(fk, plain.length);
  const out = await buffer(Readable.from([plain]).pipe(e));
  return { out, sha: e.sha256() };
};
const dec = (c: Buffer, size: number, opts = {}) => buffer(Readable.from([c]).pipe(new DecryptStream(fk, size, opts)));

describe("encrypted folder format", () => {
  for (const size of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 17]) {
    it(`round-trips ${size} bytes with the exact predicted size`, async () => {
      const plain = randomBytes(size);
      const { out, sha } = await enc(plain);
      expect(out.length).toBe(cipherSize(size));
      expect(sha).toBe(createHash("sha256").update(plain).digest("hex"));
      expect((await dec(out, size)).equals(plain)).toBe(true);
    });
  }

  it("reads any byte range from the needed chunks only", async () => {
    const plain = randomBytes(5 * CHUNK + 123);
    const { out } = await enc(plain);
    for (const [s, e] of [[0, 10], [CHUNK - 5, CHUNK + 5], [2 * CHUNK + 7, 5 * CHUNK + 122], [5 * CHUNK + 100, 5 * CHUNK + 122]] as const) {
      const r = cipherRange(plain.length, s, e);
      const part = out.subarray(r.from, r.to + 1);
      const got = await dec(part, plain.length, { header: out.subarray(0, HEADER_LEN), fromChunk: r.first, skip: s - r.first * CHUNK, take: e - s + 1 });
      expect(got.equals(plain.subarray(s, e + 1))).toBe(true);
    }
  });

  it("detects tampering, truncation and the wrong key", async () => {
    const plain = randomBytes(2 * CHUNK + 5);
    const { out } = await enc(plain);
    const flipped = Buffer.from(out);
    flipped[HEADER_LEN + 100]! ^= 1;
    await expect(dec(flipped, plain.length)).rejects.toThrow(/damaged/);
    await expect(dec(out.subarray(0, HEADER_LEN + CHUNK + 16), plain.length)).rejects.toThrow(/damaged/);
    await expect(buffer(Readable.from([out]).pipe(new DecryptStream(randomBytes(32), plain.length)))).rejects.toThrow(/damaged/);
  });

  it("rejects input of the wrong length when encrypting", async () => {
    await expect(buffer(Readable.from([Buffer.alloc(5)]).pipe(new EncryptStream(fk, 4)))).rejects.toThrow();
    await expect(buffer(Readable.from([Buffer.alloc(3)]).pipe(new EncryptStream(fk, 4)))).rejects.toThrow();
  });

  it("wraps the folder key with the password", async () => {
    const h = await wrapKey(fk, "correct horse", "v1");
    expect(JSON.stringify(h)).not.toContain(fk.toString("base64url"));
    expect((await unwrapKey(h, "correct horse"))!.equals(fk)).toBe(true);
    expect(await unwrapKey(h, "wrong")).toBeNull();
    expect(await unwrapKey({ ...h, id: "other" }, "correct horse")).toBeNull();
  });

  it("seals the index so names are unreadable", async () => {
    const idx = { v: 1 as const, gen: 3, state: "encrypted" as const, entries: [{ path: "Taxes/2024.pdf", dir: false, id: "a".repeat(24), size: 4 }] };
    const sealed = sealIndex(fk, idx, "v1");
    expect(sealed.toString("latin1")).not.toContain("Taxes");
    expect(openIndex(fk, sealed, "v1")).toEqual(idx);
    expect(openIndex(fk, sealed, "v2")).toBeNull();
    expect(openIndex(randomBytes(32), sealed, "v1")).toBeNull();
    void text;
  });
});
