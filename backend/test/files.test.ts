import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authed, listAs, login, makeHarness, withRef, type Harness } from "./helpers.js";

/**
 * These tests check that the app (a) always uses the *caller's own* DSM
 * session and (b) faithfully surfaces DSM's permission decisions. They run
 * against a fake DSM, so they do NOT prove real DSM enforcement; see
 * docs/TEST_RESULTS.md for the live tests to run on the NAS.
 */
describe("File Station access", () => {
  let h: Harness;
  let alice: string;
  let bob: string;
  beforeEach(async () => {
    h = await makeHarness();
    alice = (await login(h, "alice", "alice-pw")).cookie!;
    bob = (await login(h, "bob", "bob-pw")).cookie!;
  });
  afterEach(async () => h.close());

  it("requires a session for file APIs", async () => {
    for (const url of ["/api/files/shares", withRef(h, undefined, "/api/files/download?path=/home/todo.txt"), "/api/files/info", "/api/files/recents"]) {
      const res = await h.app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(401);
    }
    const list = await h.app.inject({ method: "POST", url: "/api/files/list", headers: { "x-csrf-token": "x" }, payload: { path: "/home" } });
    expect(list.statusCode).toBe(401);
  });

  it("rejects a forged session cookie", async () => {
    const res = await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed("forged-value") });
    expect(res.statusCode).toBe(401);
  });

  it("lists only the shares DSM returns for each user", async () => {
    const a = await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(alice) });
    const b = await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(bob) });
    expect(a.json().items.map((i: { name: string }) => i.name)).toEqual(["home", "docs", "media"]);
    expect(b.json().items.map((i: { name: string }) => i.name)).toEqual(["home"]);
    expect(a.headers["cache-control"]).toBe("no-store");
  });

  it("uses each user's own DSM session for their requests", async () => {
    h.dsm.requests.length = 0;
    await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(bob) });
    const req = h.dsm.requests.find((r) => r.params.get("method") === "list_share")!;
    expect(req.params.get("_sid")).toBe(h.dsm.sidFor("bob"));
    expect(req.url).not.toContain("_sid"); // sid in body, not URL
  });

  it("lists folder contents with normalised metadata", async () => {
    const res = await listAs(h, alice, { path: "/home", sortBy: "mtime", sortDir: "desc" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(2);
    expect(body.items[0]).toMatchObject({ name: "Notes", path: "/home/Notes", isDir: true });
    expect(body.items[1]).toMatchObject({ name: "todo.txt", isDir: false, size: 11, modifiedAt: 1700000000 });
    const req = h.dsm.requests.find((r) => r.params.get("method") === "list")!;
    expect(req.params.get("folder_path")).toBe('"/home"');
    expect(req.params.get("sort_by")).toBe('"mtime"');
    expect(req.params.get("sort_direction")).toBe('"desc"');
  });

  it("surfaces DSM's denial when a user opens a share they can't access", async () => {
    const res = await listAs(h, bob, { path: "/docs" });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
    // Alice, who has access, succeeds on the same path.
    const ok = await listAs(h, alice, { path: "/docs" });
    expect(ok.statusCode).toBe(200);
  });

  it("rejects path traversal before it reaches DSM", async () => {
    h.dsm.requests.length = 0;
    for (const p of ["/home/../docs", "home", "/home/./x", "/home\\..\\docs", "/home/%00", "/home//docs", "/"]) {
      const res = await listAs(h, bob, { path: p === "/home/%00" ? "/home/\u0000" : p });
      expect(res.statusCode, p).toBe(400);
    }
    expect(h.dsm.requests.filter((r) => r.params.get("method") === "list")).toHaveLength(0);
  });

  it("streams a permitted file as a forced download with only safe headers", async () => {
    const res = await h.app.inject({ method: "GET", url: withRef(h, alice, "/api/files/download?path=/home/todo.txt"), ...authed(alice) });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("buy milk\n\n");
    expect(res.headers["content-disposition"]).toBe(`attachment; filename="todo.txt"; filename*=UTF-8''todo.txt`);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-internal-dsm"]).toBeUndefined();
  });

  it("resumes downloads: ranges with validators, If-Range, and DSMs that ignore Range", async () => {
    const url = withRef(h, alice, "/api/files/download?path=/media/clip.mp4");
    const full = await h.app.inject({ method: "GET", url, ...authed(alice) });
    expect(full.statusCode).toBe(200);
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-length"]).toBe("26");
    const etag = String(full.headers.etag);
    const lastModified = String(full.headers["last-modified"]);
    expect(etag).toMatch(/^"[0-9a-z]+-[0-9a-z]+"$/);
    expect(lastModified).toBe(new Date(1700000000 * 1000).toUTCString());

    const part = await h.app.inject({ method: "GET", url, ...authed(alice), headers: { ...authed(alice).headers, range: "bytes=10-", "if-range": etag } });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 10-25/26");
    expect(part.body).toBe("klmnopqrstuvwxyz");
    // Validator by date works too.
    const byDate = await h.app.inject({ method: "GET", url, ...authed(alice), headers: { ...authed(alice).headers, range: "bytes=0-2", "if-range": lastModified } });
    expect(byDate.body).toBe("abc");
    // The file changed since: send the whole thing rather than splice two versions.
    const stale = await h.app.inject({ method: "GET", url, ...authed(alice), headers: { ...authed(alice).headers, range: "bytes=10-", "if-range": '"old"' } });
    expect(stale.statusCode).toBe(200);
    expect(stale.body).toBe("abcdefghijklmnopqrstuvwxyz");
    // Past the end.
    const beyond = await h.app.inject({ method: "GET", url, ...authed(alice), headers: { ...authed(alice).headers, range: "bytes=99-" } });
    expect(beyond.statusCode).toBe(416);
    // A DSM that ignores Range: we slice it ourselves.
    h.dsm.honourRange = false;
    const sliced = await h.app.inject({ method: "GET", url, ...authed(alice), headers: { ...authed(alice).headers, range: "bytes=3-5" } });
    expect(sliced.statusCode).toBe(206);
    expect(sliced.body).toBe("def");
  });

  it("refuses to download a file DSM denies", async () => {
    const res = await h.app.inject({ method: "GET", url: withRef(h, bob, "/api/files/download?path=/docs/report.pdf"), ...authed(bob) });
    expect(res.statusCode).toBe(403);
  });

  it("returns 404 for a missing file", async () => {
    const res = await h.app.inject({ method: "GET", url: withRef(h, alice, "/api/files/download?path=/home/missing.txt"), ...authed(alice) });
    expect(res.statusCode).toBe(404);
  });
});
