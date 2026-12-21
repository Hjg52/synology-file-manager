import { describe, expect, it } from "vitest";
import { makeZip, sourceOf } from "./testZip";
import { rasterType, Zip } from "./zip";
import { listFolder } from "./ziplist";

const text = (b: Uint8Array | null) => new TextDecoder().decode(b!);

describe("zip reader", () => {
  it("lists and reads stored and compressed entries", async () => {
    const zip = await Zip.open(sourceOf(makeZip([{ name: "a.txt", data: "hello", store: true }, { name: "dir/b.txt", data: "x".repeat(5000) }, { name: "Ünï.txt", data: "u" }])));
    expect(zip.entries.map((e) => [e.name, e.size])).toEqual([["a.txt", 5], ["dir/b.txt", 5000], ["Ünï.txt", 1]]);
    expect(zip.entries[0]!.modified).toEqual(new Date(2026, 2, 14, 10, 30, 0));
    expect(text(await zip.read("a.txt"))).toBe("hello");
    expect(text(await zip.read("dir/b.txt"))).toBe("x".repeat(5000));
    expect(await zip.read("nope")).toBeNull();
  });

  it("lists a big zip from its end only", async () => {
    const src = sourceOf(makeZip([{ name: "big.bin", data: new Uint8Array(3_000_000), store: true }]));
    expect((await Zip.open(src)).entries).toHaveLength(1);
    expect(src.bytesRead).toBeLessThan(70_000);
  });

  it("copes with data in front of the zip", async () => {
    const zip = await Zip.open(sourceOf(makeZip([{ name: "a", data: "ok" }], 777)));
    expect(text(await zip.read("a"))).toBe("ok");
  });

  it("stops zip bombs by real output, whatever size they claim", async () => {
    const zip = await Zip.open(sourceOf(makeZip([{ name: "bomb", data: new Uint8Array(20_000_000), claim: 10 }])));
    await expect(zip.read("bomb", { max: 1_000_000 })).rejects.toThrow("too big");
    expect((await zip.read("bomb", { max: 1_000_000, partial: true }))!.length).toBe(1_000_000);
  });

  it("explains password-protected, old and damaged files", async () => {
    const locked = await Zip.open(sourceOf(makeZip([{ name: "a", data: "x", encrypted: true }])));
    expect(locked.entries[0]!.encrypted).toBe(true);
    await expect(locked.read("a")).rejects.toThrow("password-protected");
    const ole = new Uint8Array(100);
    ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    await expect(Zip.open(sourceOf(ole))).rejects.toThrow("password-protected or in an older Office format");
    await expect(Zip.open(sourceOf(new Uint8Array(0)))).rejects.toThrow("damaged");
    const cut = makeZip([{ name: "a", data: "hello world, hello world" }]);
    cut.fill(0xff, 31, 45);
    await expect((await Zip.open(sourceOf(cut))).read("a")).rejects.toThrow("damaged");
  });

  it("never crashes on random damage", async () => {
    const good = makeZip([{ name: "a.txt", data: "hello hello hello" }, { name: "b/c.txt", data: "more" }]);
    let seed = 1;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 400; i++) {
      const bad = good.slice();
      for (let k = 0; k < 4; k++) bad[rnd(bad.length)] = rnd(256);
      try {
        const zip = await Zip.open(sourceOf(bad));
        for (const e of zip.entries) await zip.read(e.name);
      } catch (e) {
        expect((e as Error).constructor.name, String(e)).toBe("DocError");
      }
    }
  });

  it("knows pictures by their bytes and never accepts SVG", () => {
    expect(rasterType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("image/png");
    expect(rasterType(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
  });
});

describe("zip listing", () => {
  it("shows one folder at a time, folders first, without spoofed names", async () => {
    const { entries } = await Zip.open(sourceOf(makeZip([{ name: "z.txt", data: "1" }, { name: "docs/a10.txt", data: "1" }, { name: "docs/a2.txt", data: "1" }, { name: "docs/deep/x", data: "1" }, { name: "empty/", data: "" }, { name: "photo\u202egpj.exe", data: "1" }])));
    expect(listFolder(entries, "").map((r) => [r.name, r.isDir, r.files])).toEqual([["docs", true, 3], ["empty", true, 0], ["photogpj.exe", false, 0], ["z.txt", false, 0]]);
    expect(listFolder(entries, "docs/").map((r) => r.name)).toEqual(["deep", "a2.txt", "a10.txt"]);
    expect(listFolder(entries, "empty/")).toEqual([]);
  });
});
