import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderLocks, loadLockKey } from "../src/locks/locks.js";
import { login, makeHarness, withRef, type Harness } from "./helpers.js";

type Who = { cookie: string; csrf: string };
type Item = { name: string; path: string; ref: string; isDir: boolean; lock?: { id: string; state: string } };

describe("password-locked folders", () => {
  let h: Harness;
  let alice: Who;
  let alice2: Who;
  let bob: Who;

  beforeEach(async () => {
    h = await makeHarness({ UPLOAD_STAGING_DIR: mkdtempSync(join(tmpdir(), "sfm-lk-")) });
    const who = async (u: string, p: string) => {
      const r = await login(h, u, p);
      return { cookie: r.cookie!, csrf: r.body.csrfToken! };
    };
    alice = await who("alice", "alice-pw");
    alice2 = await who("alice", "alice-pw");
    bob = await who("bob", "bob-pw");
  });
  afterEach(async () => h.close());

  const call = (w: Who, method: "GET" | "POST", url: string, payload?: unknown) =>
    h.app.inject({
      method,
      url: url.includes("path=") ? withRef(h, w.cookie, url) : url,
      cookies: { "__Host-sfm_session": w.cookie },
      headers: { "x-csrf-token": w.csrf },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });
  const list = async (w: Who, path: string) => call(w, "POST", "/api/files/list", { path });
  const items = async (w: Who, path: string) => ((await list(w, path)).json() as { items: Item[] }).items;
  const lockPrivate = async (disguise: string | null = "Recipes") => {
    const r = await call(alice, "POST", "/api/files/locks", { path: "/docs/private", password: "open sesame", disguise });
    expect(r.statusCode, r.body).toBe(200);
    return (r.json() as { id: string }).id;
  };
  const unlock = (w: Who, id: string, password = "open sesame") => call(w, "POST", `/api/files/locks/${id}/unlock`, { password });

  it("shows a locked folder only under its disguise, with no real name or path", async () => {
    const id = await lockPrivate();
    const res = await list(alice, "/docs");
    expect(res.body).not.toMatch(/private/i);
    const locked = (res.json() as { items: Item[] }).items.find((i) => i.lock)!;
    expect(locked).toEqual({ name: "Recipes", path: `locked:${id}`, ref: "", isDir: true, lock: { id, state: "locked" } });
  });

  it("without a disguise, keeps the real name but still hides the path", async () => {
    const id = await lockPrivate(null);
    const locked = (await items(alice, "/docs")).find((i) => i.lock)!;
    expect(locked).toMatchObject({ name: "private", path: `locked:${id}`, ref: "" });
  });

  it("refuses everything inside a locked folder", async () => {
    await lockPrivate();
    expect((await list(alice, "/docs/private")).statusCode).toBe(423);
    expect((await list(alice, "/docs/PRIVATE")).statusCode).toBe(423);
    expect((await call(alice, "GET", "/api/files/download?path=/docs/private/salary.xlsx")).statusCode).toBe(423);
    expect((await call(alice, "GET", "/api/files/archive?path=/docs")).statusCode).toBe(423);
    expect((await call(alice, "POST", "/api/files/rename", { path: "/docs/private", name: "x" })).statusCode).toBe(423);
    expect((await call(alice, "POST", "/api/files/delete", { paths: ["/docs"].map((p) => p + "/private") })).statusCode).toBe(423);
    expect((await call(alice, "POST", "/api/files/transfer", { paths: ["/docs/private"], dest: "/home", mode: "copy" })).statusCode).toBe(423);
    expect((await call(alice, "POST", "/api/files/folder", { parent: "/docs/private", name: "x" })).statusCode).toBe(423);
    expect((await call(alice, "POST", "/api/files/search", { path: "/docs/private", query: "s" })).statusCode).toBe(423);
    expect((await call(alice, "POST", "/api/files/uploads", { dest: "/docs/private", name: "a.txt", size: 1 })).statusCode).toBe(423);
    expect(h.dsm.tree["/docs/private"]!.map((e) => e.name)).toEqual(["salary.xlsx"]);
  });

  it("keeps locked folders and their contents out of search results", async () => {
    await lockPrivate();
    const start = await call(alice, "POST", "/api/files/search", { path: "/docs", query: "a" });
    const { searchId } = start.json() as { searchId: string };
    const res = await call(alice, "GET", `/api/files/search/${searchId}`);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/salary|private|Recipes/i);
  });

  it("unlocks with the password until the page reloads (lock-all), per session", async () => {
    const id = await lockPrivate();
    expect((await unlock(alice, id, "wrong")).statusCode).toBe(401);
    const ok = await unlock(alice, id);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ path: "/docs/private" });

    expect((await list(alice, "/docs/private")).statusCode).toBe(200);
    expect((await list(alice, "/docs/private")).json()).toMatchObject({ inLock: true });
    expect((await items(alice, "/docs")).find((i) => i.name === "private")).toMatchObject({ path: "/docs/private", lock: { id, state: "unlocked" } });
    // Another session of the same user is still locked.
    expect((await list(alice2, "/docs/private")).statusCode).toBe(423);

    // The browser calls lock-all on every page load.
    expect((await call(alice, "POST", "/api/files/locks/lock-all", {})).statusCode).toBe(200);
    expect((await list(alice, "/docs/private")).statusCode).toBe(423);

    await unlock(alice, id);
    await call(alice, "POST", `/api/files/locks/${id}/lock`, {});
    expect((await list(alice, "/docs/private")).statusCode).toBe(423);
  });

  it("is per user: other accounts are unaffected and can't use the lock", async () => {
    const r = await call(alice, "POST", "/api/files/locks", { path: "/home/Notes", password: "pw12", disguise: "Misc" });
    const { id } = r.json() as { id: string };
    expect((await items(bob, "/home")).map((i) => i.name)).toContain("Notes");
    expect((await unlock(bob, id, "pw12")).statusCode).toBe(404);
  });

  it("throttles password guessing", async () => {
    const id = await lockPrivate();
    for (let i = 0; i < 5; i++) expect((await unlock(alice, id, "nope")).statusCode).toBe(401);
    expect((await unlock(alice, id)).statusCode).toBe(429);
  });

  it("follows a rename, refuses a move, and needs the password to change or remove", async () => {
    const id = await lockPrivate();
    await unlock(alice, id);
    expect((await call(alice, "POST", "/api/files/transfer", { paths: ["/docs/private"], dest: "/home", mode: "move" })).statusCode).toBe(409);
    expect((await call(alice, "POST", "/api/files/rename", { path: "/docs/private", name: "hidden" })).statusCode).toBe(200);
    await call(alice, "POST", "/api/files/locks/lock-all", {});
    expect((await list(alice, "/docs/hidden")).statusCode).toBe(423);
    expect((await items(alice, "/docs")).find((i) => i.lock)?.name).toBe("Recipes");

    expect((await call(alice, "POST", `/api/files/locks/${id}/remove`, { password: "bad" })).statusCode).toBe(401);
    expect((await call(alice, "POST", `/api/files/locks/${id}/update`, { password: "open sesame", disguise: "Bills", newPassword: "new pass" })).statusCode).toBe(200);
    expect((await items(alice, "/docs")).find((i) => i.lock)?.name).toBe("Bills");
    expect((await unlock(alice, id)).statusCode).toBe(401);
    expect((await call(alice, "POST", `/api/files/locks/${id}/remove`, { password: "new pass" })).statusCode).toBe(200);
    expect((await list(alice, "/docs/hidden")).statusCode).toBe(200);
  });

  it("validates input and needs the CSRF token", async () => {
    expect((await call(alice, "POST", "/api/files/locks", { path: "/docs/private", password: "abc" })).statusCode).toBe(400);
    expect((await call(alice, "POST", "/api/files/locks", { path: "/docs/private", password: "abcd", disguise: "a/b" })).statusCode).toBe(400);
    expect((await call(alice, "POST", "/api/files/locks", { path: "/docs/private", password: "abcd", disguise: "Private" })).statusCode).toBe(400);
    expect((await call(alice, "POST", "/api/files/locks", { path: "/docs/report.pdf", password: "abcd" })).statusCode).not.toBe(200);
    expect((await call(bob, "POST", "/api/files/locks", { path: "/docs/private", password: "abcd" })).statusCode).toBe(403);
    const r = await h.app.inject({ method: "POST", url: "/api/files/locks", cookies: { "__Host-sfm_session": alice.cookie }, headers: { "x-csrf-token": "x" }, payload: { path: "/docs/private", password: "abcd" } });
    expect(r.statusCode).toBe(403);
  });

  it("stores no readable path, disguise or password", async () => {
    await lockPrivate();
    const rows = h.db.$client.prepare("SELECT * FROM folder_locks").all();
    const dump = JSON.stringify(rows);
    expect(dump).not.toMatch(/private|Recipes|open sesame/i);
    expect(dump).toMatch(/scrypt\$/);
  });

  it("forgets recent files inside a folder when it's locked, and never records new ones", async () => {
    await call(alice, "POST", "/api/files/recents", { path: "/docs/private/salary.xlsx" });
    const id = await lockPrivate();
    expect((await call(alice, "GET", "/api/files/recents")).body).not.toMatch(/salary/);
    await unlock(alice, id);
    await call(alice, "POST", "/api/files/recents", { path: "/docs/private/salary.xlsx" });
    expect(h.db.$client.prepare("SELECT * FROM recents").all()).toEqual([]);
  });

  it("drops a lock once its folder is deleted", async () => {
    const id = await lockPrivate();
    await unlock(alice, id);
    const del = await call(alice, "POST", "/api/files/delete", { paths: ["/docs/private"] });
    const { taskId } = del.json() as { taskId: string };
    expect((await call(alice, "GET", `/api/files/tasks/${taskId}`)).json()).toMatchObject({ finished: true });
    expect(await h.services.locks.forUser("alice")).toEqual([]);
  });

  it("fails closed when the lock key is lost", async () => {
    await lockPrivate();
    const other = new FolderLocks(h.db, Buffer.alloc(32, 9));
    await expect(other.forUser("alice")).rejects.toThrow(/can't be read/);
  });

  it("creates the key file once, private to the app user", () => {
    const f = join(mkdtempSync(join(tmpdir(), "sfm-key-")), "folder-locks.key");
    const a = loadLockKey(f);
    expect(loadLockKey(f).equals(a)).toBe(true);
    expect(a.length).toBe(32);
  });
});
