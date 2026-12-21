import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { login, makeHarness, withRef, type Harness } from "./helpers.js";

describe("file operations", () => {
  let h: Harness;
  let alice: { cookie: string; csrf: string };
  let bob: { cookie: string; csrf: string };
  let staging: string;

  beforeEach(async () => {
    staging = mkdtempSync(join(tmpdir(), "sfm-up-"));
    h = await makeHarness({ UPLOAD_STAGING_DIR: staging }, { uploads: { chunkSize: 100, verifyPollMs: 5 } });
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
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("base64");
    const putChunk = (who: typeof alice, id: string, off: number, part: Buffer, extra: Record<string, string> = {}) =>
      call(who, "PUT", `/api/files/uploads/${id}?offset=${off}`, part, { "content-type": "application/octet-stream", "x-chunk-sha256": sha(part), ...extra });
    const upload = async (who: typeof alice, dest: string, name: string, data: Buffer, overwrite = false) => {
      const c = await call(who, "POST", "/api/files/uploads", { dest, name, size: data.length, mtime: 1700000000000, overwrite });
      if (c.statusCode !== 200) return c;
      const { id, chunkSize } = c.json() as { id: string; chunkSize: number };
      // Send chunks in parallel (up to 4 at once) and out of order, as the browser does.
      const offsets: number[] = [];
      for (let off = 0; off < data.length; off += chunkSize) offsets.push(off);
      offsets.reverse();
      for (let i = 0; i < offsets.length; i += 4) {
        await Promise.all(
          offsets.slice(i, i + 4).map(async (off) => {
            const r = await putChunk(who, id, off, data.subarray(off, off + chunkSize));
            expect(r.statusCode, r.body).toBe(200);
          }),
        );
      }
      const done = await call(who, "POST", `/api/files/uploads/${id}/complete`);
      expect(done.statusCode).toBe(200);
      await h.services.uploads!.settled();
      return call(who, "GET", `/api/files/uploads/${id}`);
    };

    it("stages chunks (in any order) then pushes one file to DSM with the user's session and verifies it", async () => {
      const data = Buffer.from("hello chunked world, ".repeat(50));
      const st = await upload(alice, "/home", "greeting – ü.txt", data);
      expect(st.json()).toMatchObject({ state: "done", received: data.length, pushed: data.length, verified: "md5" });
      expect(h.dsm.uploads.at(-1)).toMatchObject({ path: "/home", name: "greeting – ü.txt", bytes: data.length, mtime: "1700000000000" });
      expect(h.dsm.find("/home/greeting – ü.txt")?.content).toBe(data.toString("latin1"));
      expect(h.dsm.md5Requests).toBe(1);
      expect(readdirSync(staging)).toEqual([]);
    });

    it("reports a NAS copy that doesn't match what was sent", async () => {
      h.dsm.corruptUploads = 1;
      const st = await upload(alice, "/home", "bad.bin", Buffer.alloc(250, 3));
      expect(st.json()).toMatchObject({ state: "error", error: { code: "INTERNAL" } });
      expect((st.json() as { error: { message: string } }).error.message).toMatch(/doesn't match/);
    });

    it("falls back to a size check when DSM has no MD5 API", async () => {
      h.dsm.noMd5 = true;
      await h.services.dsm!.discover(true);
      const st = await upload(alice, "/home", "s.bin", Buffer.alloc(150, 1));
      expect(st.json()).toMatchObject({ state: "done", verified: "size" });
    });

    it("retries the push when the NAS connection drops, accepting a copy that landed", async () => {
      h.dsm.dropUploadReplies = 1;
      const data = Buffer.from("x".repeat(120));
      const st = await upload(alice, "/home", "lost-reply.txt", data);
      expect(st.json()).toMatchObject({ state: "done", verified: "md5" });
      expect(h.dsm.find("/home/lost-reply.txt")?.size).toBe(120);
    });

    it("surfaces DSM's verdict on permissions, and replaces a file only when asked to", async () => {
      const denied = await upload(bob, "/docs", "x.txt", Buffer.from("x"));
      expect(denied.json()).toMatchObject({ state: "error", error: { code: "FORBIDDEN" } });
      const over = await upload(alice, "/home", "todo.txt", Buffer.from("new"), true);
      expect(over.json()).toMatchObject({ state: "done" });
      expect(h.dsm.find("/home/todo.txt")?.content).toBe("new");
    });

    it("refuses a duplicate name before any data is sent", async () => {
      const before = h.dsm.find("/home/todo.txt")?.content;
      const file = await call(alice, "POST", "/api/files/uploads", { dest: "/home", name: "todo.txt", size: 3 });
      expect(file.statusCode).toBe(409);
      expect(file.json()).toMatchObject({ error: { code: "EXISTS" } });
      const folder = await call(alice, "POST", "/api/files/uploads", { dest: "/home", name: "Notes", size: 3 });
      expect(folder.statusCode).toBe(409);
      expect(folder.json()).toMatchObject({ error: { code: "EXISTS_FOLDER" } });
      expect(readdirSync(staging)).toEqual([]);
      expect(h.dsm.find("/home/todo.txt")?.content).toBe(before);
    });

    it("doesn't overwrite a file that appears on the NAS while the upload is running", async () => {
      const c = await call(alice, "POST", "/api/files/uploads", { dest: "/home", name: "late.txt", size: 3 });
      const { id } = c.json() as { id: string };
      await putChunk(alice, id, 0, Buffer.from("new"));
      h.dsm.tree["/home"]!.push({ name: "late.txt", isdir: false, size: 5, content: "first" });
      await call(alice, "POST", `/api/files/uploads/${id}/complete`);
      await h.services.uploads!.settled();
      expect((await call(alice, "GET", `/api/files/uploads/${id}`)).json()).toMatchObject({ state: "error", error: { code: "CONFLICT" } });
      expect(h.dsm.find("/home/late.txt")?.content).toBe("first");
    });

    it("checks many names at once, in the order given, with the user's own DSM session", async () => {
      const r = await call(alice, "POST", "/api/files/uploads/check", { dest: "/home", names: ["new.txt", "todo.txt", "Notes"] });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toEqual({ existing: [null, "file", "folder"] });
      const infos = h.dsm.requests.filter((q) => q.params.get("method") === "getinfo");
      expect(infos).toHaveLength(1);
      expect(infos[0]!.params.get("_sid")).toBe(h.dsm.sidFor("alice"));
    });

    it("tells a user nothing about names in a folder DSM doesn't let them see", async () => {
      const r = await call(bob, "POST", "/api/files/uploads/check", { dest: "/docs", names: ["report.pdf", "nothing.pdf"] });
      expect(r.json()).toEqual({ existing: [null, null] });
    });

    it("validates the names and folder it is asked to check", async () => {
      for (const body of [{ dest: "/home/../docs", names: ["a"] }, { dest: "/home", names: ["../docs/report.pdf"] }, { dest: "/home", names: [] }, { dest: "/home", names: Array(201).fill("a") }]) {
        expect((await call(alice, "POST", "/api/files/uploads/check", body)).statusCode).toBe(400);
      }
    });

    it("accepts chunks far larger than the JSON body limit", async () => {
      await h.close();
      h = await makeHarness({ UPLOAD_STAGING_DIR: staging }, { uploads: { chunkSize: 2 * 1024 * 1024 } });
      const a = await login(h, "alice", "alice-pw");
      alice = { cookie: a.cookie!, csrf: a.body.csrfToken! };
      const data = Buffer.alloc(3 * 1024 * 1024, 7);
      const st = await upload(alice, "/home", "big.bin", data);
      expect(st.json()).toMatchObject({ state: "done", received: data.length });
      expect(h.dsm.find("/home/big.bin")?.size).toBe(data.length);
    });

    it("falls back to a query-string sid if DSM ignores the multipart one", async () => {
      h.dsm.uploadSidFrom = "query";
      const st = await upload(alice, "/home", "q.txt", Buffer.from("abc"));
      expect(st.json()).toMatchObject({ state: "done" });
    });

    it("accepts gzip-compressed chunks and checks the decoded bytes", async () => {
      const data = Buffer.from("compressible text ".repeat(20)); // 360 bytes, 4 chunks
      const c = await call(alice, "POST", "/api/files/uploads", { dest: "/home", name: "z.txt", size: data.length });
      const { id } = c.json() as { id: string };
      for (let off = 0; off < data.length; off += 100) {
        const part = data.subarray(off, off + 100);
        const r = await call(alice, "PUT", `/api/files/uploads/${id}?offset=${off}`, gzipSync(part), {
          "content-type": "application/octet-stream",
          "content-encoding": "gzip",
          "x-chunk-length": String(part.length),
          "x-chunk-sha256": sha(part),
        });
        expect(r.statusCode, r.body).toBe(200);
      }
      // A compressed chunk without its decoded length is refused; so is a bomb.
      const noLen = await call(alice, "PUT", `/api/files/uploads/${id}?offset=0`, gzipSync(data.subarray(0, 100)), { "content-type": "application/octet-stream", "content-encoding": "gzip" });
      expect(noLen.statusCode).toBe(400);
      const bomb = await call(alice, "PUT", `/api/files/uploads/${id}?offset=0`, gzipSync(Buffer.alloc(10 * 1024 * 1024)), { "content-type": "application/octet-stream", "content-encoding": "gzip", "x-chunk-length": "100" });
      expect(bomb.statusCode).toBe(400);
      // The bomb un-received chunk 0: send it again, then finish.
      expect((await putChunk(alice, id, 0, data.subarray(0, 100))).statusCode).toBe(200);
      expect((await call(alice, "POST", `/api/files/uploads/${id}/complete`)).statusCode).toBe(200);
      await h.services.uploads!.settled();
      expect(h.dsm.find("/home/z.txt")?.content).toBe(data.toString("latin1"));
    });

    it("rejects corrupted, misaligned, oversized and foreign chunks", async () => {
      const c = await call(alice, "POST", "/api/files/uploads", { dest: "/home", name: "a.bin", size: 150 });
      const { id } = c.json() as { id: string };
      const body = Buffer.alloc(100, 1);
      expect((await putChunk(alice, id, 50, body.subarray(0, 50))).statusCode).toBe(400); // not on a chunk boundary
      expect((await putChunk(alice, id, 0, Buffer.alloc(101))).statusCode).toBe(400); // too long
      expect((await putChunk(alice, id, 100, Buffer.alloc(40))).statusCode).toBe(400); // last chunk must be 50
      const corrupt = await call(alice, "PUT", `/api/files/uploads/${id}?offset=0`, body, { "content-type": "application/octet-stream", "x-chunk-sha256": sha(Buffer.alloc(100, 2)) });
      expect(corrupt.statusCode).toBe(400);
      expect(corrupt.json()).toMatchObject({ error: { message: expect.stringMatching(/checksum/) } });
      expect((await putChunk(bob, id, 0, body)).statusCode).toBe(404);
      expect((await putChunk(alice, id, 0, body)).statusCode).toBe(200);
      expect((await call(alice, "POST", `/api/files/uploads/${id}/complete`)).statusCode).toBe(409);
      expect((await call(bob, "DELETE", `/api/files/uploads/${id}`)).statusCode).toBe(404);
      expect((await call(alice, "DELETE", `/api/files/uploads/${id}`)).statusCode).toBe(200);
      expect(readdirSync(staging)).toEqual([]);
    });

    it("resumes an unfinished upload of the same file, even from a new sign-in", async () => {
      const data = Buffer.from("r".repeat(250));
      const meta = { dest: "/home", name: "resume.bin", size: data.length, mtime: 1700000000000 };
      const first = (await call(alice, "POST", "/api/files/uploads", meta)).json() as { id: string };
      expect((await putChunk(alice, first.id, 100, data.subarray(100, 200))).statusCode).toBe(200);
      const again = await login(h, "alice", "alice-pw");
      const alice2 = { cookie: again.cookie!, csrf: again.body.csrfToken! };
      const resumed = (await call(alice2, "POST", "/api/files/uploads", meta)).json() as { id: string; received: number; doneChunks: number[] };
      expect(resumed).toMatchObject({ id: first.id, received: 100, doneChunks: [1] });
      // Another account never picks it up.
      const other = (await call(bob, "POST", "/api/files/uploads", meta)).json() as { id: string };
      expect(other.id).not.toBe(first.id);
      for (const off of [0, 200]) expect((await putChunk(alice2, first.id, off, data.subarray(off, off + 100))).statusCode).toBe(200);
      expect((await call(alice2, "POST", `/api/files/uploads/${first.id}/complete`)).statusCode).toBe(200);
      await h.services.uploads!.settled();
      expect(h.dsm.find("/home/resume.bin")?.content).toBe(data.toString("latin1"));
    });

    it("refuses files over the configured limit", async () => {
      const r = await call(alice, "POST", "/api/files/uploads", { dest: "/home", name: "big.iso", size: 2 ** 45 });
      expect(r.statusCode).toBe(400);
    });
  });
});
