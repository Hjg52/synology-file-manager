import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { login, makeHarness, withRef, type Harness } from "./helpers.js";

describe("file operations", () => {
  let h: Harness;
  let alice: { cookie: string; csrf: string };
  let bob: { cookie: string; csrf: string };
  let staging: string;

  beforeEach(async () => {
    staging = mkdtempSync(join(tmpdir(), "sfm-up-"));
    h = await makeHarness({ UPLOAD_STAGING_DIR: staging });
    const a = await login(h, "alice", "alice-pw");
    const b = await login(h, "bob", "bob-pw");
    alice = { cookie: a.cookie!, csrf: a.body.csrfToken! };
    bob = { cookie: b.cookie!, csrf: b.body.csrfToken! };
  });
  afterEach(async () => h.close());

  const call = (who: { cookie: string; csrf: string }, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    h.app.inject({ method, url: url.includes("path=") ? withRef(h, who.cookie, url) : url, cookies: { "__Host-sfm_session": who.cookie }, headers: { "x-csrf-token": who.csrf, ...headers }, ...(payload !== undefined ? { payload: payload as never } : {}) });
  const names = (folder: string) => (h.dsm.tree[folder] ?? []).map((e) => e.name).sort();
  const runTask = async (who: typeof alice, res: { json: () => unknown; statusCode: number }) => {
    expect(res.statusCode).toBe(200);
    const { taskId } = res.json() as { taskId: string };
    return call(who, "GET", `/api/files/tasks/${taskId}`);
  };

  it("creates folders and validates names", async () => {
    const ok = await call(alice, "POST", "/api/files/folder", { parent: "/home", name: "Trips" });
    expect(ok.statusCode).toBe(200);
    expect(names("/home")).toContain("Trips");
    for (const bad of ["", "..", "a/b", "a\\b", " lead", "x\u0000"]) {
      const r = await call(alice, "POST", "/api/files/folder", { parent: "/home", name: bad });
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    const sent = h.dsm.requests.filter((r) => r.params.get("api") === "SYNO.FileStation.CreateFolder").at(-1)!;
    expect(sent.params.get("_sid")).toBe(h.dsm.sidFor("alice"));
  });

  it("requires the session CSRF token for writes", async () => {
    const r = await h.app.inject({ method: "POST", url: "/api/files/folder", cookies: { "__Host-sfm_session": alice.cookie }, headers: { "x-csrf-token": "nope" }, payload: { parent: "/home", name: "X" } });
    expect(r.statusCode).toBe(403);
    expect(names("/home")).not.toContain("X");
  });

  it("lets DSM refuse writes the user isn't allowed to make", async () => {
    expect((await call(bob, "POST", "/api/files/folder", { parent: "/docs", name: "Mine" })).statusCode).toBe(403);
    expect((await call(alice, "POST", "/api/files/folder", { parent: "/media", name: "Mine" })).statusCode).toBe(403);
    expect((await call(bob, "POST", "/api/files/rename", { path: "/docs/report.pdf", name: "x.pdf" })).statusCode).toBe(403);
    const del = await runTask(bob, await call(bob, "POST", "/api/files/delete", { paths: ["/docs/report.pdf"] }));
    expect(del.statusCode).toBe(403);
    expect(names("/docs")).toContain("report.pdf");
  });

  it("renames, and reports name clashes as conflicts", async () => {
    const r = await call(alice, "POST", "/api/files/rename", { path: "/home/todo.txt", name: "done.txt" });
    expect(r.statusCode).toBe(200);
    expect(names("/home")).toEqual(["Notes", "done.txt"]);
    const clash = await call(alice, "POST", "/api/files/rename", { path: "/home/done.txt", name: "Notes" });
    expect(clash.statusCode).toBe(409);
    expect((await call(alice, "POST", "/api/files/rename", { path: "/home", name: "x" })).statusCode).toBe(400);
  });

  it("copies and moves via background tasks, with conflict detection", async () => {
    const copy = await runTask(alice, await call(alice, "POST", "/api/files/transfer", { paths: ["/home/todo.txt"], dest: "/docs", mode: "copy" }));
    expect(copy.json()).toMatchObject({ finished: true, progress: 1 });
    expect(names("/docs")).toContain("todo.txt");
    expect(names("/home")).toContain("todo.txt");

    const again = await runTask(alice, await call(alice, "POST", "/api/files/transfer", { paths: ["/home/todo.txt"], dest: "/docs", mode: "copy" }));
    expect(again.statusCode).toBe(409);
    const over = await runTask(alice, await call(alice, "POST", "/api/files/transfer", { paths: ["/home/todo.txt"], dest: "/docs", mode: "copy", overwrite: true }));
    expect(over.statusCode).toBe(200);

    const move = await runTask(alice, await call(alice, "POST", "/api/files/transfer", { paths: ["/home/Notes"], dest: "/docs/private", mode: "move" }));
    expect(move.statusCode).toBe(200);
    expect(names("/home")).not.toContain("Notes");
    expect(names("/docs/private/Notes")).toEqual(["a.md"]);
  });

  it("refuses moving a folder into itself before asking DSM", async () => {
    const r = await call(alice, "POST", "/api/files/transfer", { paths: ["/home/Notes"], dest: "/home/Notes", mode: "move" });
    expect(r.statusCode).toBe(400);
    expect(h.dsm.requests.some((x) => x.params.get("api") === "SYNO.FileStation.CopyMove")).toBe(false);
  });

  it("deletes via a background task; maps nested DSM errors", async () => {
    const ok = await runTask(alice, await call(alice, "POST", "/api/files/delete", { paths: ["/home/todo.txt"] }));
    expect(ok.statusCode).toBe(200);
    expect(names("/home")).toEqual(["Notes"]);
    expect((await call(alice, "POST", "/api/files/delete", { paths: ["/home"] })).statusCode).toBe(400);
  });

  it("keeps task ids private to the session that started them", async () => {
    const start = await call(alice, "POST", "/api/files/delete", { paths: ["/home/todo.txt"] });
    const { taskId } = start.json() as { taskId: string };
    expect((await call(bob, "GET", `/api/files/tasks/${taskId}`)).statusCode).toBe(404);
    expect((await call(bob, "POST", `/api/files/tasks/${taskId}/cancel`)).statusCode).toBe(404);
    expect(taskId).not.toMatch(/^FileStation_/);
  });

  it("searches with DSM as the user", async () => {
    const start = await call(alice, "POST", "/api/files/search", { path: "/docs", query: "sal" });
    const { searchId } = start.json() as { searchId: string };
    const list = await call(alice, "GET", `/api/files/search/${searchId}`);
    expect(list.json()).toMatchObject({ finished: true, total: 1, items: [{ name: "salary.xlsx", path: "/docs/private/salary.xlsx" }] });
    expect((await call(bob, "GET", `/api/files/search/${searchId}`)).statusCode).toBe(404);
    expect((await call(bob, "POST", "/api/files/search", { path: "/docs", query: "sal" })).statusCode).toBe(403);
    expect((await call(alice, "DELETE", `/api/files/search/${searchId}`)).statusCode).toBe(200);
  });

  it("downloads folders and selections as a zip", async () => {
    const r = await call(alice, "GET", "/api/files/archive?path=/home/Notes&path=/home/todo.txt");
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("application/zip");
    expect(r.headers["content-disposition"]).toContain('filename="home.zip"');
    const one = await call(alice, "GET", "/api/files/archive?path=/home/Notes");
    expect(one.headers["content-disposition"]).toContain('filename="Notes.zip"');
    expect((await call(bob, "GET", "/api/files/archive?path=/docs/private")).statusCode).toBe(403);
  });

  it("keeps favourites per user, as bookmarks only", async () => {
    await call(alice, "POST", "/api/files/favourites", { path: "/docs/private", isDir: true });
    await call(alice, "POST", "/api/files/favourites", { path: "/docs/private", isDir: true });
    expect((await call(alice, "GET", "/api/files/favourites")).json()).toMatchObject({ items: [{ path: "/docs/private", name: "private", isDir: true }] });
    expect((await call(bob, "GET", "/api/files/favourites")).json()).toEqual({ items: [] });
    // A bookmark grants nothing: bob still can't list it.
    await call(bob, "POST", "/api/files/favourites", { path: "/docs/private", isDir: true });
    expect((await call(bob, "POST", "/api/files/list", { path: "/docs/private" })).statusCode).toBe(403);
    await call(alice, "POST", "/api/files/favourites/remove", { path: "/docs/private" });
    expect((await call(alice, "GET", "/api/files/favourites")).json()).toEqual({ items: [] });
  });

  describe("chunked upload", () => {
    const upload = async (who: typeof alice, dest: string, name: string, data: Buffer, chunk: number, overwrite = false) => {
      const c = await call(who, "POST", "/api/files/uploads", { dest, name, size: data.length, mtime: 1700000000000, overwrite });
      if (c.statusCode !== 200) return c;
      const { id } = c.json() as { id: string };
      for (let off = 0; off < data.length; off += chunk) {
        const part = data.subarray(off, off + chunk);
        const r = await call(who, "PUT", `/api/files/uploads/${id}?offset=${off}`, part, { "content-type": "application/octet-stream" });
        expect(r.statusCode, r.body).toBe(200);
      }
      const done = await call(who, "POST", `/api/files/uploads/${id}/complete`);
      expect(done.statusCode).toBe(200);
      await h.services.uploads!.settled();
      return call(who, "GET", `/api/files/uploads/${id}`);
    };

    it("stages chunks then pushes one file to DSM with the user's session", async () => {
      const data = Buffer.from("hello chunked world, ".repeat(50));
      const st = await upload(alice, "/home", "greeting – ü.txt", data, 100);
      expect(st.json()).toMatchObject({ state: "done", received: data.length });
      expect(h.dsm.uploads.at(-1)).toMatchObject({ path: "/home", name: "greeting – ü.txt", bytes: data.length, mtime: "1700000000000" });
      expect(h.dsm.find("/home/greeting – ü.txt")?.size).toBe(data.length);
      expect(readdirSync(staging)).toEqual([]);
    });

    it("surfaces DSM's verdict: permission denied and name conflicts", async () => {
      const denied = await upload(bob, "/docs", "x.txt", Buffer.from("x"), 10);
      expect(denied.json()).toMatchObject({ state: "error", error: { code: "FORBIDDEN" } });
      const clash = await upload(alice, "/home", "todo.txt", Buffer.from("new"), 10);
      expect(clash.json()).toMatchObject({ state: "error", error: { code: "CONFLICT" } });
      const over = await upload(alice, "/home", "todo.txt", Buffer.from("new"), 10, true);
      expect(over.json()).toMatchObject({ state: "done" });
      expect(h.dsm.find("/home/todo.txt")?.content).toBe("new");
    });

    it("accepts chunks far larger than the JSON body limit", async () => {
      const data = Buffer.alloc(3 * 1024 * 1024, 7);
      const st = await upload(alice, "/home", "big.bin", data, 2 * 1024 * 1024);
      expect(st.json()).toMatchObject({ state: "done", received: data.length });
      expect(h.dsm.find("/home/big.bin")?.size).toBe(data.length);
    });

    it("falls back to a query-string sid if DSM ignores the multipart one", async () => {
      h.dsm.uploadSidFrom = "query";
      const st = await upload(alice, "/home", "q.txt", Buffer.from("abc"), 10);
      expect(st.json()).toMatchObject({ state: "done" });
    });

    it("rejects out-of-order, oversized and foreign chunks", async () => {
      const c = await call(alice, "POST", "/api/files/uploads", { dest: "/home", name: "a.bin", size: 10 });
      const { id } = c.json() as { id: string };
      const put = (who: typeof alice, off: number, body: Buffer) => call(who, "PUT", `/api/files/uploads/${id}?offset=${off}`, body, { "content-type": "application/octet-stream" });
      expect((await put(alice, 5, Buffer.from("abcde"))).statusCode).toBe(409);
      expect((await put(alice, 0, Buffer.from("abcdefghijk"))).statusCode).toBe(400);
      expect((await put(bob, 0, Buffer.from("abc"))).statusCode).toBe(404);
      expect((await put(alice, 0, Buffer.from("abcde"))).statusCode).toBe(200);
      expect((await call(alice, "POST", `/api/files/uploads/${id}/complete`)).statusCode).toBe(409);
      expect((await call(bob, "DELETE", `/api/files/uploads/${id}`)).statusCode).toBe(404);
      expect((await call(alice, "DELETE", `/api/files/uploads/${id}`)).statusCode).toBe(200);
      expect(readdirSync(staging)).toEqual([]);
    });

    it("refuses files over the configured limit", async () => {
      const r = await call(alice, "POST", "/api/files/uploads", { dest: "/home", name: "big.iso", size: 2 ** 45 });
      expect(r.statusCode).toBe(400);
    });
  });
});
