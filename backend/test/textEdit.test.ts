import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { login, makeHarness, type Harness } from "./helpers.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const PW = "edit pass";

/** Saving from the text editor: an ordinary upload that names the version it replaces (TD-039). */
describe("saving an edited text file", () => {
  let h: Harness;
  let alice: { cookie: string; csrf: string };
  let staging: string;

  beforeEach(async () => {
    staging = mkdtempSync(join(tmpdir(), "sfm-ed-"));
    h = await makeHarness({ UPLOAD_STAGING_DIR: staging }, { uploads: { verifyPollMs: 5 } });
    const a = await login(h, "alice", "alice-pw");
    alice = { cookie: a.cookie!, csrf: a.body.csrfToken! };
  });
  afterEach(async () => h.close());

  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    h.app.inject({ method, url, cookies: { "__Host-sfm_session": alice.cookie }, headers: { "x-csrf-token": alice.csrf, ...headers }, ...(payload !== undefined ? { payload: payload as never } : {}) });
  const start = async (dest: string, name: string, text: string, extra: Record<string, unknown> = {}) => {
    const c = await call("POST", "/api/files/uploads", { dest, name, size: Buffer.byteLength(text), overwrite: true, resume: false, ...extra });
    expect(c.statusCode, c.body).toBe(200);
    const st = c.json() as { id: string; doneChunks: number[] };
    if (text) expect((await call("PUT", `/api/files/uploads/${st.id}?offset=0`, Buffer.from(text), { "content-type": "application/octet-stream" })).statusCode).toBe(200);
    return st;
  };
  const finish = async (id: string) => {
    const c = await call("POST", `/api/files/uploads/${id}/complete`);
    await h.services.uploads!.settled();
    return { complete: c, end: (await call("GET", `/api/files/uploads/${id}`)).json() as { state: string; verified?: string; error?: { code: string } } };
  };
  const save = async (dest: string, name: string, text: string, expectSha256?: string) => (await finish((await start(dest, name, text, expectSha256 ? { expectSha256 } : {})).id)).end;
  const onNas = (dir: string, name: string) => h.dsm.tree[dir]!.find((e) => e.name === name);
  const encryptNotes = async () => {
    const { id } = (await call("POST", "/api/files/locks", { path: "/home/Notes", password: PW })).json() as { id: string };
    await call("POST", `/api/files/locks/${id}/unlock`, { password: PW });
    for (const step of ["encrypt", "finish"]) {
      expect((await call("POST", `/api/files/locks/${id}/${step}`, { password: PW })).statusCode).toBe(200);
      for (;;) {
        const st = (await call("GET", `/api/files/locks/${id}/status`)).json() as { job: { running: boolean; error?: string } };
        expect(st.job.error).toBeUndefined();
        if (!st.job.running) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    return id;
  };
  const read = async (path: string) => (await call("GET", `/api/files/download?r=${encodeURIComponent(h.services.crypto!.sealPath(alice.cookie, path))}`)).body;

  it("replaces the file when it is still the version that was opened", async () => {
    expect(await save("/home", "todo.txt", "buy bread\n", sha("buy milk\n\n"))).toMatchObject({ state: "done", verified: "md5" });
    expect(onNas("/home", "todo.txt")!.content).toBe("buy bread\n");
  });

  it("can empty a file", async () => {
    expect((await save("/home", "todo.txt", "", sha("buy milk\n\n"))).state).toBe("done");
    expect(onNas("/home", "todo.txt")!.size).toBe(0);
  });

  it("refuses with CHANGED, touching nothing, when the file changed on the NAS (same size and time)", async () => {
    onNas("/home", "todo.txt")!.content = "buy eggs\n\n";
    const st = await save("/home", "todo.txt", "buy bread\n", sha("buy milk\n\n"));
    expect(st).toMatchObject({ state: "error", error: { code: "CHANGED" } });
    expect(onNas("/home", "todo.txt")!.content).toBe("buy eggs\n\n");
  });

  it("refuses with CHANGED when the file was deleted, and when it grew far past the editor's limit", async () => {
    h.dsm.tree["/home"] = h.dsm.tree["/home"]!.filter((e) => e.name !== "todo.txt");
    expect(await save("/home", "todo.txt", "x", sha("buy milk\n\n"))).toMatchObject({ error: { code: "CHANGED" } });
    expect(onNas("/home", "todo.txt")).toBeUndefined();
    const big = "a".repeat(3 * 1024 * 1024);
    h.dsm.tree["/home"]!.push({ name: "todo.txt", isdir: false, size: big.length, content: big });
    expect(await save("/home", "todo.txt", "x", sha("buy milk\n\n"))).toMatchObject({ error: { code: "CHANGED" } });
    expect(onNas("/home", "todo.txt")!.size).toBe(big.length);
  });

  it("overwrites a changed file only when no version is named", async () => {
    onNas("/home", "todo.txt")!.content = "buy eggs\n\n";
    expect((await save("/home", "todo.txt", "mine")).state).toBe("done");
    expect(onNas("/home", "todo.txt")!.content).toBe("mine");
  });

  it("never picks up the chunks of an earlier unfinished save of the same size", async () => {
    const first = await start("/home", "todo.txt", "AAAA");
    const second = await start("/home", "todo.txt", "BBBB");
    expect(second.id).not.toBe(first.id);
    expect(second.doneChunks).toEqual([]);
    // Nor may an ordinary upload resume it.
    const third = await call("POST", "/api/files/uploads", { dest: "/home", name: "todo.txt", size: 4, overwrite: true });
    expect([first.id, second.id]).not.toContain((third.json() as { id: string }).id);
  });

  it("lets DSM refuse a save the user may not make", async () => {
    h.dsm.tree["/media"]!.push({ name: "list.txt", isdir: false, size: 1, content: "a" });
    expect(await save("/media", "list.txt", "b", sha("a"))).toMatchObject({ state: "error", error: { code: "FORBIDDEN" } });
    expect(onNas("/media", "list.txt")!.content).toBe("a");
  });

  it("rejects a malformed version", async () => {
    const r = await call("POST", "/api/files/uploads", { dest: "/home", name: "todo.txt", size: 1, overwrite: true, expectSha256: "nope" });
    expect(r.statusCode).toBe(400);
  });

  it("saves inside an encrypted folder without writing plaintext, and detects changes there", async () => {
    await encryptNotes();
    expect((await save("/home/Notes", "a.md", "# edited secret", sha("# a"))).state).toBe("done");
    expect(await read("/home/Notes/a.md")).toBe("# edited secret");
    expect(JSON.stringify(h.dsm.tree["/home/Notes"])).not.toContain("edited secret");
    const blobs = h.dsm.tree["/home/Notes"]!.length;

    // Based on the first version, which has been replaced by now.
    expect(await save("/home/Notes", "a.md", "# stale", sha("# a"))).toMatchObject({ state: "error", error: { code: "CHANGED" } });
    expect(await read("/home/Notes/a.md")).toBe("# edited secret");
    expect(h.dsm.tree["/home/Notes"]!.length).toBe(blobs);
    // A deleted (or never existing) file counts as changed too.
    expect(await save("/home/Notes", "gone.md", "# x", sha("# a"))).toMatchObject({ error: { code: "CHANGED" } });
  });

  it("refuses to save into a folder that was locked meanwhile, encrypted or not", async () => {
    const id = await encryptNotes();
    const up = await start("/home/Notes", "a.md", "# plaintext leak", { expectSha256: sha("# a") });
    await call("POST", `/api/files/locks/${id}/lock`, {});
    const { complete } = await finish(up.id);
    expect(complete.statusCode).toBe(423);
    expect(JSON.stringify(h.dsm.tree["/home/Notes"])).not.toContain("plaintext leak");
    expect(readdirSync(staging).length).toBe(1); // still staged (encrypted), so it can be finished after unlocking
  });
});
