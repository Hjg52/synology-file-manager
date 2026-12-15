import { afterEach, describe, expect, it } from "vitest";
import pino from "pino";
import { Writable } from "node:stream";
import { auditEvents } from "../src/db/schema.js";
import { authed, listAs, login, makeHarness, refOf, type Harness } from "./helpers.js";

/**
 * Privacy: file and folder names must never appear in URLs, logs or anything
 * that outlives the session in the browser, and nothing about the NAS may be
 * learned without signing in.
 */
describe("privacy", () => {
  let h: Harness;
  afterEach(async () => h?.close());

  const csrf = (cookie: string) => h.services.crypto!.csrfToken(cookie);
  const get = (url: string, cookie?: string) => h.app.inject({ method: "GET", url, ...(cookie ? { cookies: { "__Host-sfm_session": cookie } } : {}) });

  it("gives every listed item an opaque ref that doesn't reveal its name", async () => {
    h = await makeHarness();
    const alice = (await login(h, "alice", "alice-pw")).cookie!;
    const shares = (await get("/api/files/shares", alice)).json();
    const list = (await listAs(h, alice, { path: "/home" })).json();
    for (const i of [...shares.items, ...list.items]) {
      expect(i.ref).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(i.ref).not.toContain(i.name);
      expect(Buffer.from(i.ref, "base64url").toString("latin1")).not.toContain(i.name);
    }
    // Stable within a session, so the browser can cache thumbnails.
    expect((await listAs(h, alice, { path: "/home" })).json().items[1].ref).toBe(list.items[1].ref);
  });

  it("downloads by ref and refuses plain paths in the URL", async () => {
    h = await makeHarness();
    const alice = (await login(h, "alice", "alice-pw")).cookie!;
    const ok = await get(`/api/files/download?r=${refOf(h, alice, "/home/todo.txt")}`, alice);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("buy milk");
    const plain = await get("/api/files/download?path=/home/todo.txt", alice);
    expect(plain.statusCode).toBe(400);
  });

  it("won't open a ref from another user's session, an old session, or a tampered one", async () => {
    h = await makeHarness();
    const alice = (await login(h, "alice", "alice-pw")).cookie!;
    const bob = (await login(h, "bob", "bob-pw")).cookie!;
    const aliceRef = refOf(h, alice, "/home/todo.txt");
    h.dsm.requests.length = 0;

    // Bob replays Alice's link: rejected before anything reaches DSM.
    const replay = await get(`/api/files/download?r=${aliceRef}`, bob);
    expect(replay.statusCode).toBe(400);
    expect(replay.body).not.toContain("todo");

    // Tampered ref.
    const flipped = aliceRef.slice(0, 20) + (aliceRef[20] === "A" ? "B" : "A") + aliceRef.slice(21);
    expect((await get(`/api/files/download?r=${flipped}`, alice)).statusCode).toBe(400);
    expect((await get(`/api/files/thumb?r=not-a-ref`, alice)).statusCode).toBe(400);
    expect(h.dsm.requests.filter((r) => r.params.get("api") === "SYNO.FileStation.Download")).toHaveLength(0);

    // Alice signs out and back in: her old links are dead.
    await h.app.inject({ method: "POST", url: "/api/auth/logout", payload: {}, ...authed(alice, csrf(alice)) });
    const again = (await login(h, "alice", "alice-pw")).cookie!;
    expect((await get(`/api/files/download?r=${aliceRef}`, again)).statusCode).toBe(400);
  });

  it("reveals nothing about files to anonymous callers, whatever they send", async () => {
    h = await makeHarness();
    const alice = (await login(h, "alice", "alice-pw")).cookie!;
    const ref = refOf(h, alice, "/home/todo.txt");
    h.dsm.requests.length = 0;
    for (const url of [`/api/files/download?r=${ref}`, `/api/files/stream?r=${ref}`, `/api/files/thumb?r=${ref}`, `/api/files/archive?r=${ref}`, "/api/files/favourites", "/api/files/recents", "/api/files/info"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(401);
      expect(res.json()).toEqual({ error: { code: "UNAUTHENTICATED", message: "Please sign in." } });
    }
    // Before sign-in, a bad path and a good path look identical.
    for (const path of ["/home", "/does/not/exist", "/../etc"]) {
      const res = await h.app.inject({ method: "POST", url: "/api/files/list", headers: { "x-csrf-token": "x" }, payload: { path } });
      expect(res.statusCode).toBe(401);
    }
    expect(h.dsm.requests.filter((r) => String(r.params.get("api")).startsWith("SYNO.FileStation"))).toHaveLength(0);
  });

  it("keeps file and folder names out of the server log", async () => {
    const lines: string[] = [];
    const sink = new Writable({ write: (chunk, _enc, cb) => (lines.push(String(chunk)), cb()) });
    h = await makeHarness({}, { logger: pino({ level: "trace" }, sink) });
    const a = await login(h, "alice", "alice-pw");
    const alice = a.cookie!;
    await listAs(h, alice, { path: "/home/Notes" });
    await get(`/api/files/download?r=${refOf(h, alice, "/home/todo.txt")}`, alice);
    await get("/api/files/download?path=/home/secret-plans.txt", alice);
    await h.app.inject({ method: "POST", url: "/api/files/folder", payload: { parent: "/home", name: "Diary" }, ...authed(alice, csrf(alice)) });
    const log = lines.join("\n");
    expect(log).toContain('"route":"/api/files/download"');
    for (const name of ["Notes", "todo.txt", "secret-plans", "Diary"]) expect(log, name).not.toContain(name);
    expect(log).not.toContain(alice);
    expect(log).not.toContain("alice-pw");
    // The admin-only audit table still records what happened.
    const audit = await h.db.select().from(auditEvents);
    expect(audit.some((r) => r.event === "file_op" && r.detail?.includes("Diary"))).toBe(true);
  });

  it("uses a browser-session cookie and clears cached files on sign-out", async () => {
    h = await makeHarness();
    const { res, cookie } = await login(h, "alice", "alice-pw");
    const c = res.cookies.find((x) => x.name === "__Host-sfm_session")!;
    expect(c.maxAge).toBeUndefined();
    expect(c.expires).toBeUndefined();
    expect(c.httpOnly).toBe(true);
    expect(c.secure).toBe(true);
    expect(c.sameSite).toBe("Strict");
    const out = await h.app.inject({ method: "POST", url: "/api/auth/logout", payload: {}, ...authed(cookie!, csrf(cookie!)) });
    expect(out.statusCode).toBe(200);
    expect(out.headers["clear-site-data"]).toBe('"cache"');
  });

  it("signs an account out everywhere, and doesn't keep IP or browser with sessions", async () => {
    h = await makeHarness();
    const phone = (await login(h, "alice", "alice-pw")).cookie!;
    const laptop = (await login(h, "alice", "alice-pw")).cookie!;
    const bob = (await login(h, "bob", "bob-pw")).cookie!;
    const rows = h.db.$client.prepare("SELECT ip, user_agent FROM sessions").all() as { ip: unknown; user_agent: unknown }[];
    // No IP; the device label (Signed-in devices, TD-034) is only stored encrypted.
    expect(rows.every((r) => r.ip === null)).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/mozilla|iphone|safari|chrome|lightmyrequest|password|passkey|·/i);
    const out = await h.app.inject({ method: "POST", url: "/api/auth/logout-all", payload: {}, ...authed(laptop, csrf(laptop)) });
    expect(out.statusCode).toBe(200);
    expect(out.json().ended).toBe(2);
    expect(out.headers["clear-site-data"]).toBe('"cache"');
    expect((await get("/api/files/shares", phone)).statusCode).toBe(401);
    expect((await get("/api/files/shares", bob)).statusCode).toBe(200);
  });

  it("keeps recently opened files per user on the server", async () => {
    h = await makeHarness();
    const alice = (await login(h, "alice", "alice-pw")).cookie!;
    const bob = (await login(h, "bob", "bob-pw")).cookie!;
    const post = (who: string, url: string, payload: unknown) => h.app.inject({ method: "POST", url, payload: payload as never, ...authed(who, csrf(who)) });
    for (let i = 0; i < 14; i++) expect((await post(alice, "/api/files/recents", { path: `/home/f${i}.txt` })).statusCode).toBe(200);
    await post(alice, "/api/files/recents", { path: "/home/f3.txt", modifiedAt: 1700000000 });
    const mine = (await get("/api/files/recents", alice)).json().items as { path: string; ref: string; modifiedAt?: number }[];
    expect(mine).toHaveLength(12);
    expect(mine[0]).toMatchObject({ path: "/home/f3.txt", modifiedAt: 1700000000 });
    expect(mine[0]!.ref).toBe(refOf(h, alice, "/home/f3.txt"));
    expect(mine.map((r) => r.path)).not.toContain("/home/f0.txt");
    expect((await get("/api/files/recents", bob)).json().items).toEqual([]);
    expect((await post(alice, "/api/files/recents", { path: "/../x" })).statusCode).toBe(400);
    await post(alice, "/api/files/recents/clear", {});
    expect((await get("/api/files/recents", alice)).json().items).toEqual([]);
  });

  it("drops a renamed file from recents", async () => {
    h = await makeHarness();
    const alice = (await login(h, "alice", "alice-pw")).cookie!;
    const post = (url: string, payload: unknown) => h.app.inject({ method: "POST", url, payload: payload as never, ...authed(alice, csrf(alice)) });
    await post("/api/files/recents", { path: "/home/todo.txt" });
    const r = await post("/api/files/rename", { path: "/home/todo.txt", name: "done.txt" });
    expect(r.statusCode).toBe(200);
    expect(r.json().item.ref).toBe(refOf(h, alice, "/home/done.txt"));
    expect((await get("/api/files/recents", alice)).json().items).toEqual([]);
  });
});
