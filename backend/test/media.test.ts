import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { byteSlice } from "../src/security/byteSlice.js";
import { parseRange, inlineType } from "../src/security/media.js";
import { login, makeHarness, withRef, type Harness } from "./helpers.js";

describe("media streaming and thumbnails", () => {
  let h: Harness;
  let alice: string;
  let bob: string;
  beforeEach(async () => {
    h = await makeHarness();
    alice = (await login(h, "alice", "alice-pw")).cookie!;
    bob = (await login(h, "bob", "bob-pw")).cookie!;
  });
  afterEach(async () => h.close());

  const get = (url: string, cookie: string, headers: Record<string, string> = {}) =>
    h.app.inject({ method: "GET", url: withRef(h, cookie, url), cookies: { "__Host-sfm_session": cookie }, headers });

  it("streams a video inline with a safe, allow-listed content type", async () => {
    const res = await get("/api/files/stream?path=/media/clip.mp4", alice);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("abcdefghijklmnopqrstuvwxyz");
    expect(res.headers["content-type"]).toBe("video/mp4");
    expect(res.headers["content-disposition"]).toMatch(/^inline;/);
    expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["accept-ranges"]).toBe("bytes");
  });

  it("passes through DSM partial content for seeking", async () => {
    const res = await get("/api/files/stream?path=/media/clip.mp4", alice, { range: "bytes=10-14" });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe("klmno");
    expect(res.headers["content-range"]).toBe("bytes 10-14/26");
    const sent = h.dsm.requests.filter((r) => r.params.get("method") === "download").at(-1)!;
    expect(sent.params.get("_sid")).toBe(h.dsm.sidFor("alice"));
  });

  it("still supports seeking when DSM ignores Range", async () => {
    h.dsm.honourRange = false;
    const mid = await get("/api/files/stream?path=/media/clip.mp4", alice, { range: "bytes=20-" });
    expect(mid.statusCode).toBe(206);
    expect(mid.body).toBe("uvwxyz");
    expect(mid.headers["content-range"]).toBe("bytes 20-25/26");
    expect(mid.headers["content-length"]).toBe("6");
    const bounded = await get("/api/files/stream?path=/media/clip.mp4", alice, { range: "bytes=0-2" });
    expect(bounded.body).toBe("abc");
    const beyond = await get("/api/files/stream?path=/media/clip.mp4", alice, { range: "bytes=99-" });
    expect(beyond.statusCode).toBe(416);
    expect(beyond.headers["content-range"]).toBe("bytes */26");
  });

  it("never renders scriptable types inline: PDFs and text go out as opaque attachments for the app's own viewer", async () => {
    for (const p of ["/media/evil.svg", "/home/todo.txt", "/docs/report.pdf"]) {
      const res = await get(`/api/files/stream?path=${encodeURIComponent(p)}`, alice);
      expect(res.statusCode, p).toBe(200);
      expect(res.headers["content-type"], p).toBe("application/octet-stream");
      expect(res.headers["content-disposition"], p).toMatch(/^attachment;/);
      expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    }
    const part = await get("/api/files/stream?path=/home/todo.txt", alice, { range: "bytes=0-2" });
    expect(part.statusCode).toBe(206);
    expect(part.body).toBe("buy");
  });

  it("sends Office, EPUB, zip and HEIC files only as opaque attachments, with ranges, and only to people DSM allows", async () => {
    const names = ["a.docx", "a.docm", "a.xlsx", "a.xlsm", "a.pptx", "a.pptm", "a.epub", "a.zip", "a.cbz", "a.heic", "a.heif"];
    for (const name of names) h.dsm.tree["/media"]!.push({ name, isdir: false, size: 6, content: "PK\u0003\u0004zz" });
    for (const name of names) {
      const url = `/api/files/stream?path=${encodeURIComponent(`/media/${name}`)}`;
      const res = await get(url, alice, { range: "bytes=0-1" });
      expect(res.statusCode, name).toBe(206);
      expect(res.body, name).toBe("PK");
      expect(res.headers["content-range"], name).toBe("bytes 0-1/6");
      expect(res.headers["content-type"], name).toBe("application/octet-stream");
      expect(res.headers["content-disposition"], name).toMatch(/^attachment;/);
      expect(res.headers["content-security-policy"], name).toBe("sandbox; default-src 'none'");
      expect(res.headers["cache-control"], name).toBe("no-store");
      expect((await get(url, bob)).statusCode, name).toBe(403);
    }
  });

  it("refuses unknown types", async () => {
    h.dsm.tree["/home"]!.push({ name: "setup.exe", isdir: false, size: 2, content: "MZ" }, { name: "Letter.doc", isdir: false, size: 2, content: "PK" }, { name: "backup.7z", isdir: false, size: 2, content: "7z" });
    for (const p of ["/home/setup.exe", "/home/Letter.doc", "/home/backup.7z"]) {
      expect((await get(`/api/files/stream?path=${encodeURIComponent(p)}`, alice)).statusCode, p).toBe(400);
    }
  });

  it("enforces DSM permissions on streams and thumbnails", async () => {
    expect((await get("/api/files/stream?path=/media/clip.mp4", bob)).statusCode).toBe(403);
    expect((await get("/api/files/thumb?path=/media/photo.jpg", bob)).statusCode).toBe(403);
    expect((await h.app.inject({ method: "GET", url: withRef(h, undefined, "/api/files/stream?path=/media/clip.mp4") })).statusCode).toBe(401);
    expect((await h.app.inject({ method: "GET", url: withRef(h, undefined, "/api/files/thumb?path=/media/photo.jpg") })).statusCode).toBe(401);
  });

  it("serves DSM thumbnails as JPEG, kept out of the browser cache by default", async () => {
    const res = await get("/api/files/thumb?path=/media/phone.heic&size=large", alice);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("THUMB:large:phone.heic");
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect((await get("/api/files/stream?path=/media/clip.mp4", alice)).headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
  });

  it("allows a private browser cache only when MEDIA_BROWSER_CACHE is on", async () => {
    await h.close();
    h = await makeHarness({ MEDIA_BROWSER_CACHE: "true" });
    alice = (await login(h, "alice", "alice-pw")).cookie!;
    const res = await get("/api/files/thumb?path=/media/photo.jpg", alice);
    expect(res.headers["cache-control"]).toBe("private, max-age=3600");
  });

  it("doesn't ask DSM for thumbnails of non-media files, and 404s missing ones", async () => {
    const before = h.dsm.thumbRequests;
    expect((await get("/api/files/thumb?path=/home/todo.txt", alice)).statusCode).toBe(400);
    expect(h.dsm.thumbRequests).toBe(before);
    expect((await get("/api/files/thumb?path=/media/nope.jpg", alice)).statusCode).toBe(404);
    expect((await get("/api/files/thumb?path=/media/photo.jpg&size=huge", alice)).statusCode).toBe(400);
  });
});

describe("media helpers", () => {
  it("parses only simple byte ranges", () => {
    expect(parseRange("bytes=0-")).toEqual({ start: 0, end: undefined });
    expect(parseRange("bytes=5-9")).toEqual({ start: 5, end: 9 });
    expect(parseRange("bytes=-500")).toBeNull();
    expect(parseRange("bytes=0-1,5-6")).toBeNull();
    expect(parseRange("bytes=9-5")).toBeNull();
    expect(parseRange(undefined)).toBeNull();
  });
  it("never allows SVG or HTML inline", () => {
    expect(inlineType("/a/b.svg")).toBeNull();
    expect(inlineType("/a/b.html")).toBeNull();
    expect(inlineType("/a/B.JPG")).toBe("image/jpeg");
  });
  it("slices across chunk boundaries", async () => {
    const src = Readable.from([Buffer.from("abcd"), Buffer.from("efgh"), Buffer.from("ijkl")]);
    const out: Buffer[] = [];
    for await (const c of src.pipe(byteSlice(3, 9))) out.push(c as Buffer);
    expect(Buffer.concat(out).toString()).toBe("defghij");
  });
});
