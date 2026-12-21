import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { login, makeHarness, withRef, type Harness } from "./helpers.js";

type Who = { cookie: string; csrf: string };
type Item = { name: string; path: string; isDir: boolean; size?: number; lock?: { id: string; state: string } };

const PW = "vault pass";

describe("encrypted folders", () => {
  let h: Harness;
  let alice: Who;
  let staging: string;
  const big = randomBytes(200_000);

  beforeEach(async () => {
    staging = mkdtempSync(join(tmpdir(), "sfm-v-"));
    h = await makeHarness({ UPLOAD_STAGING_DIR: staging });
    // A folder with a nested folder and a file spanning several chunks.
    h.dsm.tree["/home/Notes"]!.push({ name: "Tax", isdir: true }, { name: "photo.jpg", isdir: false, size: big.length, content: big.toString("latin1") });
    h.dsm.tree["/home/Notes/Tax"] = [{ name: "return 2024.pdf", isdir: false, size: 11, content: "SECRET-TAX!" }];
    const r = await login(h, "alice", "alice-pw");
    alice = { cookie: r.cookie!, csrf: r.body.csrfToken! };
  });
  afterEach(async () => h.close());

  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    h.app.inject({
      method,
      url: url.includes("path=") ? withRef(h, alice.cookie, url) : url,
      cookies: { "__Host-sfm_session": alice.cookie },
      headers: { "x-csrf-token": alice.csrf, ...headers },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });
  const list = async (path: string) => {
    const r = await call("POST", "/api/files/list", { path });
    return { status: r.statusCode, body: r.json() as { items: Item[]; encrypted?: boolean } };
  };
  const nasNames = (dir: string) => (h.dsm.tree[dir] ?? []).map((e) => e.name);
  const nasDump = () => JSON.stringify(Object.entries(h.dsm.tree).filter(([k]) => k.startsWith("/home/Notes")));
  const waitJob = async (id: string, tries = 200) => {
    for (let i = 0; i < tries; i++) {
      const st = (await call("GET", `/api/files/locks/${id}/status`)).json() as { state: string; job: { running: boolean; error?: string } | null };
      if (!st.job?.running) return st;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("job didn't finish");
  };
  const setup = async () => {
    const r = await call("POST", "/api/files/locks", { path: "/home/Notes", password: PW, disguise: "Misc" });
    const { id } = r.json() as { id: string };
    expect((await call("POST", `/api/files/locks/${id}/unlock`, { password: PW })).statusCode).toBe(200);
    return id;
  };
  const encryptFully = async (id: string) => {
    expect((await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW })).statusCode).toBe(200);
    expect(await waitJob(id)).toMatchObject({ state: "copies", job: { running: false } });
    expect((await call("POST", `/api/files/locks/${id}/finish`, { password: PW })).statusCode).toBe(200);
    const st = await waitJob(id);
    expect(st.job?.error).toBeUndefined();
    expect(st.state).toBe("encrypted");
  };
  const upload = async (dest: string, name: string, data: Buffer) => {
    const c = await call("POST", "/api/files/uploads", { dest, name, size: data.length });
    expect(c.statusCode, c.body).toBe(200);
    const { id } = c.json() as { id: string };
    expect((await call("PUT", `/api/files/uploads/${id}?offset=0`, data, { "content-type": "application/octet-stream" })).statusCode).toBe(200);
    expect((await call("POST", `/api/files/uploads/${id}/complete`)).statusCode).toBe(200);
    await h.services.uploads!.settled();
    return (await call("GET", `/api/files/uploads/${id}`)).json() as { state: string; error?: unknown };
  };

  it("step 1 makes encrypted copies and leaves the originals; step 2 verifies and removes them", async () => {
    const id = await setup();
    await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW });
    await waitJob(id);
    expect(nasNames("/home/Notes")).toEqual(expect.arrayContaining(["a.md", "Tax", "photo.jpg", ".sfm-vault"]));
    // The app never lists its own vault files.
    expect((await list("/home/Notes")).body.items.map((i) => i.name).sort()).toEqual(["Tax", "a.md", "photo.jpg"]);

    await call("POST", `/api/files/locks/${id}/finish`, { password: PW });
    const st = await waitJob(id);
    expect(st.state).toBe("encrypted");
    // On the NAS: only opaque files. No names, no contents.
    const names = nasNames("/home/Notes");
    expect(names.every((n) => /^[0-9a-f]{24}\.sfm$|^\.sfm-(vault|index-[ab])$/.test(n))).toBe(true);
    expect(h.dsm.tree["/home/Notes/Tax"]).toBeUndefined();
    expect(nasDump()).not.toMatch(/SECRET-TAX|return 2024|photo\.jpg|a\.md/);
    expect(nasDump()).not.toContain(big.subarray(1000, 1040).toString("latin1"));
  });

  it("checks for duplicate names against the decrypted index, not the encrypted files", async () => {
    const id = await setup();
    await encryptFully(id);
    const blob = nasNames("/home/Notes").find((n) => /^[0-9a-f]{24}\.sfm$/.test(n))!;
    const r = await call("POST", "/api/files/uploads/check", { dest: "/home/Notes", names: ["photo.jpg", "Tax", "new.jpg", ".sfm-vault", blob] });
    expect(r.json()).toEqual({ existing: ["file", "folder", null, null, null] });
    expect((await call("POST", "/api/files/uploads", { dest: "/home/Notes/Tax", name: "return 2024.pdf", size: 1 })).statusCode).toBe(409);
    await call("POST", `/api/files/locks/${id}/lock`, {});
    expect((await call("POST", "/api/files/uploads/check", { dest: "/home/Notes", names: ["photo.jpg"] })).statusCode).toBe(423);
  });

  it("browses, downloads, streams ranges, uploads, renames, makes folders, searches and deletes inside", async () => {
    const id = await setup();
    await encryptFully(id);
    const root = await list("/home/Notes");
    expect(root.body.encrypted).toBe(true);
    expect(root.body.items.map((i) => i.name)).toEqual(["Tax", "a.md", "photo.jpg"]);
    expect((await list("/home/Notes/Tax")).body.items.map((i) => i.name)).toEqual(["return 2024.pdf"]);

    const dl = await call("GET", "/api/files/download?path=/home/Notes/Tax/return 2024.pdf");
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toBe("SECRET-TAX!");
    expect(dl.headers["repr-digest"]).toBe(`sha-256=:${createHash("sha256").update("SECRET-TAX!").digest("base64")}:`);
    const dlPart = await call("GET", "/api/files/download?path=/home/Notes/Tax/return 2024.pdf", undefined, { range: "bytes=7-" });
    expect(dlPart.statusCode).toBe(206);
    expect(dlPart.body).toBe("TAX!");
    const full = await call("GET", "/api/files/stream?path=/home/Notes/photo.jpg");
    expect(full.rawPayload.equals(big)).toBe(true);
    const part = await call("GET", "/api/files/stream?path=/home/Notes/photo.jpg", undefined, { range: "bytes=65000-140000" });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 65000-140000/${big.length}`);
    expect(part.rawPayload.equals(big.subarray(65000, 140001))).toBe(true);
    // Also when DSM ignores Range.
    h.dsm.honourRange = false;
    const part2 = await call("GET", "/api/files/stream?path=/home/Notes/photo.jpg", undefined, { range: "bytes=70000-70010" });
    expect(part2.rawPayload.equals(big.subarray(70000, 70011))).toBe(true);

    const up = await upload("/home/Notes/Tax", "new note.txt", Buffer.from("PLAIN-UPLOAD"));
    expect(up.state).toBe("done");
    expect(nasDump()).not.toMatch(/PLAIN-UPLOAD|new note/);
    expect((await call("GET", "/api/files/download?path=/home/Notes/Tax/new note.txt")).body).toBe("PLAIN-UPLOAD");
    // Files the browser's own readers open follow the same rules: ranges while unlocked, nothing once locked.
    for (const name of ["plan.docx", "IMG_1.heic"]) {
      expect((await upload("/home/Notes", name, Buffer.from("PK-CONTAINER"))).state).toBe("done");
      const head = await call("GET", `/api/files/stream?path=/home/Notes/${name}`, undefined, { range: "bytes=0-1" });
      expect([head.statusCode, head.body, head.headers["content-type"], head.headers["content-range"]]).toEqual([206, "PK", "application/octet-stream", "bytes 0-1/12"]);
      expect((await call("GET", `/api/files/thumb?path=/home/Notes/${name}`)).statusCode).not.toBe(200);
      await call("POST", `/api/files/locks/${id}/lock`);
      expect((await call("GET", `/api/files/stream?path=/home/Notes/${name}`)).statusCode).toBe(423);
      await call("POST", `/api/files/locks/${id}/unlock`, { password: PW });
      await call("POST", "/api/files/delete", { paths: [`/home/Notes/${name}`] });
    }
    // Staging is encrypted at rest and cleaned up.
    expect(readdirSync(staging).map((f) => readFileSync(join(staging, f), "latin1")).join("")).not.toContain("PLAIN-UPLOAD");

    expect((await call("POST", "/api/files/folder", { parent: "/home/Notes", name: "Bills" })).statusCode).toBe(200);
    expect((await call("POST", "/api/files/rename", { path: "/home/Notes/Tax", name: "Taxes" })).statusCode).toBe(200);
    expect((await list("/home/Notes/Taxes")).body.items.map((i) => i.name).sort()).toEqual(["new note.txt", "return 2024.pdf"]);
    expect(nasDump()).not.toMatch(/Taxes|Bills/);

    const s = await call("POST", "/api/files/search", { path: "/home/Notes", query: "2024" });
    const res = await call("GET", `/api/files/search/${(s.json() as { searchId: string }).searchId}`);
    expect((res.json() as { items: Item[] }).items.map((i) => i.path)).toEqual(["/home/Notes/Taxes/return 2024.pdf"]);

    const blobsBefore = nasNames("/home/Notes").filter((n) => n.endsWith(".sfm")).length;
    const del = await call("POST", "/api/files/delete", { paths: ["/home/Notes/Taxes"] });
    expect(del.statusCode).toBe(200);
    expect(nasNames("/home/Notes").filter((n) => n.endsWith(".sfm")).length).toBe(blobsBefore - 2);
    expect((await list("/home/Notes")).body.items.map((i) => i.name)).toEqual(["Bills", "a.md", "photo.jpg"]);

    expect((await call("POST", "/api/files/transfer", { paths: ["/home/Notes/a.md"], dest: "/home", mode: "copy" })).statusCode).toBe(409);
    expect((await call("GET", "/api/files/archive?path=/home/Notes/a.md")).statusCode).toBe(400);
  });

  it("needs the password again after a reload, and survives a password change", async () => {
    const id = await setup();
    await encryptFully(id);
    await call("POST", "/api/files/locks/lock-all", {});
    expect((await list("/home/Notes")).status).toBe(423);
    expect((await call("POST", `/api/files/locks/${id}/unlock`, { password: PW })).statusCode).toBe(200);
    expect((await list("/home/Notes")).body.items).toHaveLength(3);

    expect((await call("POST", `/api/files/locks/${id}/update`, { password: PW, newPassword: "new vault pass", disguise: "Misc" })).statusCode).toBe(200);
    h.services.vaults!.forget((await h.services.locks.forUser("alice"))[0]!.vaultId!);
    await call("POST", "/api/files/locks/lock-all", {});
    expect((await call("POST", `/api/files/locks/${id}/unlock`, { password: PW })).statusCode).toBe(401);
    expect((await call("POST", `/api/files/locks/${id}/unlock`, { password: "new vault pass" })).statusCode).toBe(200);
    expect((await call("GET", "/api/files/download?path=/home/Notes/a.md")).body).toBe("# a");
    // An encrypted folder's lock can't simply be removed.
    expect((await call("POST", `/api/files/locks/${id}/remove`, { password: "new vault pass" })).statusCode).toBe(409);
  });

  it("decrypts back to a normal folder", async () => {
    const id = await setup();
    await encryptFully(id);
    await upload("/home/Notes", "later.txt", Buffer.from("added later"));
    expect((await call("POST", `/api/files/locks/${id}/decrypt`, { password: PW })).statusCode).toBe(200);
    const st = await waitJob(id);
    expect(st.job?.error).toBeUndefined();
    expect(nasNames("/home/Notes").sort()).toEqual(["Tax", "a.md", "later.txt", "photo.jpg"]);
    expect(h.dsm.find("/home/Notes/Tax/return 2024.pdf")?.content).toBe("SECRET-TAX!");
    expect(Buffer.from(h.dsm.find("/home/Notes/photo.jpg")!.content!, "latin1").equals(big)).toBe(true);
    expect((await h.services.locks.forUser("alice"))[0]!.vaultId).toBeNull();
    // Still a (plain) locked folder.
    expect((await list("/home/Notes")).status).toBe(423);
  });

  it("can be cancelled after step 1 without touching the originals", async () => {
    const id = await setup();
    await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW });
    await waitJob(id);
    expect((await call("POST", `/api/files/locks/${id}/discard`, { password: PW })).statusCode).toBe(200);
    expect(nasNames("/home/Notes").sort()).toEqual(["Tax", "a.md", "photo.jpg"]);
    expect((await call("POST", `/api/files/locks/${id}/remove`, { password: PW })).statusCode).toBe(200);
  });

  it("step 2 refuses to delete anything if a file changed after step 1", async () => {
    const id = await setup();
    await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW });
    await waitJob(id);
    // Someone edits a file on the NAS between the steps: step 2 re-encrypts it first.
    const f = h.dsm.find("/home/Notes/a.md")!;
    f.content = "# changed";
    f.size = 9;
    await call("POST", `/api/files/locks/${id}/finish`, { password: PW });
    // The fake DSM keeps one mtime for every file, so a same-size change is caught by size here.
    const st = await waitJob(id);
    expect(st.state).toBe("encrypted");
    await call("POST", `/api/files/locks/${id}/unlock`, { password: PW });
    expect((await call("GET", "/api/files/download?path=/home/Notes/a.md")).body).toBe("# changed");
  });

  it("can be recovered with the standalone script and just the password", async () => {
    const id = await setup();
    await encryptFully(id);
    const copy = mkdtempSync(join(tmpdir(), "sfm-copy-"));
    for (const e of h.dsm.tree["/home/Notes"]!) writeFileSync(join(copy, e.name), Buffer.from(e.content ?? "", "latin1"));
    const out = join(mkdtempSync(join(tmpdir(), "sfm-out-")), "restored");
    const script = join(__dirname, "../../scripts/decrypt-vault.mjs");
    const bad = spawnSync(process.execPath, [script, copy, out], { env: { ...process.env, SFM_PASSWORD: "wrong" }, encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/Wrong password/);
    const ok = spawnSync(process.execPath, [script, copy, out], { env: { ...process.env, SFM_PASSWORD: PW }, encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(readFileSync(join(out, "Tax", "return 2024.pdf"), "utf8")).toBe("SECRET-TAX!");
    expect(readFileSync(join(out, "photo.jpg")).equals(big)).toBe(true);
    expect(readFileSync(join(out, "a.md"), "utf8")).toBe("# a");
  });

  it("wrong password never starts a conversion", async () => {
    const id = await setup();
    expect((await call("POST", `/api/files/locks/${id}/encrypt`, { password: "nope" })).statusCode).toBe(401);
    expect(nasNames("/home/Notes")).not.toContain(".sfm-vault");
  });

  it("panic button locks every session, stops jobs and ends all sessions", async () => {
    const id = await setup();
    await encryptFully(id);
    // A second browser of the same account, also unlocked.
    const r = await login(h, "alice", "alice-pw");
    const phone = { cookie: r.cookie!, csrf: r.body.csrfToken! };
    const asPhone = (url: string, payload: unknown = {}) =>
      h.app.inject({ method: "POST", url, cookies: { "__Host-sfm_session": phone.cookie }, headers: { "x-csrf-token": phone.csrf }, payload: payload as never });
    expect((await asPhone(`/api/files/locks/${id}/unlock`, { password: PW })).statusCode).toBe(200);
    const unlockedMaps = () => [...((h.services.locks as unknown as { unlocked: Map<string, Map<string, Buffer | null>> }).unlocked.values())];
    const keys = unlockedMaps().flatMap((m) => [...m.values()]).filter((k): k is Buffer => k !== null);
    expect(keys.length).toBe(2);
    // A running job is told to stop.
    const lock = (await h.services.locks.forUser("alice"))[0]!;
    const fakeJob = { kind: "decrypt", running: true, done: 0, total: 1, bytesDone: 0, bytesTotal: 0 };
    (h.services.vaults as unknown as { jobs: Map<string, unknown> }).jobs.set(lock.vaultId!, fakeJob);

    const out = await asPhone("/api/auth/panic");
    expect(out.statusCode).toBe(200);
    expect(out.headers["clear-site-data"]).toBe('"cache", "cookies", "storage"');
    expect(unlockedMaps().length).toBe(0);
    expect(keys.every((k) => k.every((b) => b === 0))).toBe(true);
    expect(fakeJob).toMatchObject({ stopped: true });
    expect((await call("GET", "/api/files/shares")).statusCode).toBe(401);
    expect((await asPhone("/api/files/list", { path: "/home" })).statusCode).toBe(401);
    const audit = h.db.$client.prepare("SELECT detail FROM audit_events WHERE event = 'logout'").all() as { detail: string }[];
    expect(audit.map((a) => a.detail)).toContain("panic (2)");
  });

  const jobOf = async () => {
    const lock = (await h.services.locks.forUser("alice"))[0]!;
    return { lock, job: () => h.services.vaults!.job(lock.vaultId) };
  };
  const waitStopped = async (job: () => { running: boolean } | null) => {
    for (let i = 0; i < 1000 && job()?.running; i++) await new Promise((r) => setTimeout(r, 10));
    expect(job()?.running).toBe(false);
  };
  const aliceSids = () => [...h.dsm.sessions].filter(([, v]) => v.user === "alice").map(([k]) => k);

  it("keeps encrypting after the browser signs out, then ends the job's DSM sign-in", async () => {
    const id = await setup();
    h.dsm.dropDownloads = 1; // makes the job slow enough to sign out mid-way
    expect((await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW })).statusCode).toBe(200);
    const { job } = await jobOf();
    expect(job()?.running).toBe(true);
    expect(aliceSids()).toHaveLength(1);
    expect((await call("POST", "/api/auth/logout")).statusCode).toBe(200);
    // The browser is signed out at once...
    expect((await call("POST", "/api/files/list", { path: "/home" })).statusCode).toBe(401);
    // ...but DSM is kept signed in for the job, which finishes.
    expect(aliceSids()).toHaveLength(1);
    await waitStopped(job);
    expect(job()?.error).toBeUndefined();
    expect(nasNames("/home/Notes").filter((n) => /^[0-9a-f]{24}\.sfm$/.test(n))).toHaveLength(3);
    // Then its DSM session is ended too.
    for (let i = 0; i < 100 && aliceSids().length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(aliceSids()).toHaveLength(0);
  }, 20_000);

  it("does not sign DSM out after a job if the browser is still signed in", async () => {
    const id = await setup();
    expect((await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW })).statusCode).toBe(200);
    expect(await waitJob(id)).toMatchObject({ state: "copies" });
    await new Promise((r) => setTimeout(r, 50));
    expect(aliceSids()).toHaveLength(1);
    expect((await list("/home")).status).toBe(200);
  });

  it("sign out everywhere stops a running job and ends DSM at once", async () => {
    const id = await setup();
    h.dsm.dropDownloads = 1;
    expect((await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW })).statusCode).toBe(200);
    const { job } = await jobOf();
    expect((await call("POST", "/api/auth/logout-all")).statusCode).toBe(200);
    expect(job()).toMatchObject({ stopped: true });
    for (let i = 0; i < 100 && aliceSids().length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(aliceSids()).toHaveLength(0);
    await waitStopped(job);
    expect(job()?.error).toBeTruthy();
    // Originals untouched.
    expect(nasNames("/home/Notes")).toEqual(expect.arrayContaining(["a.md", "photo.jpg", "Tax"]));
  }, 20_000);

  it("retries a file when the NAS drops the download, and never leaves half copies", async () => {
    const id = await setup();
    h.dsm.dropDownloads = 1;
    expect((await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW })).statusCode).toBe(200);
    const st = await waitJob(id, 1000);
    expect(st.job?.error).toBeUndefined();
    expect(st.state).toBe("copies");
    const blobs = nasNames("/home/Notes").filter((n) => /^[0-9a-f]{24}\.sfm$/.test(n));
    expect(blobs).toHaveLength(3);
  }, 20_000);

  it("reports files that kept failing, keeps the originals, and resumes cleanly", async () => {
    const id = await setup();
    h.dsm.dropDownloads = 99;
    await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW });
    const st = await waitJob(id, 5000);
    expect(st.job?.error).toMatch(/couldn't be encrypted.*originals are untouched.*Resume/);
    expect(st.state).toBe("encrypting");
    expect(nasNames("/home/Notes")).toEqual(expect.arrayContaining(["a.md", "photo.jpg", "Tax"]));
    expect(nasNames("/home/Notes").filter((n) => n.endsWith(".sfm"))).toHaveLength(0);
    h.dsm.dropDownloads = 0;
    await call("POST", `/api/files/locks/${id}/encrypt`, { password: PW });
    expect(await waitJob(id)).toMatchObject({ state: "copies" });
    await call("POST", `/api/files/locks/${id}/finish`, { password: PW });
    expect(await waitJob(id)).toMatchObject({ state: "encrypted" });
    expect((await list("/home/Notes")).body.items.map((i) => i.name).sort()).toEqual(["Tax", "a.md", "photo.jpg"]);
  }, 60_000);

  it("a device that unlocked before encryption must unlock again (no empty view, no plaintext uploads)", async () => {
    const r = await login(h, "alice", "alice-pw");
    const phone = { cookie: r.cookie!, csrf: r.body.csrfToken! };
    const asPhone = (url: string, payload: unknown) =>
      h.app.inject({ method: "POST", url, cookies: { "__Host-sfm_session": phone.cookie }, headers: { "x-csrf-token": phone.csrf }, payload: payload as never });
    const id = await setup();
    expect((await asPhone(`/api/files/locks/${id}/unlock`, { password: PW })).statusCode).toBe(200);
    await encryptFully(id);
    expect((await asPhone("/api/files/list", { path: "/home/Notes" })).statusCode).toBe(423);
    expect((await asPhone("/api/files/uploads", { dest: "/home/Notes", name: "x.txt", size: 1 })).statusCode).toBe(423);
    expect((await asPhone(`/api/files/locks/${id}/unlock`, { password: PW })).statusCode).toBe(200);
    const l = await asPhone("/api/files/list", { path: "/home/Notes" });
    expect(l.statusCode).toBe(200);
    expect(l.json().encrypted).toBe(true);
  });

  it("nobody can open or change anything in a folder while it is being converted", async () => {
    const id = await setup();
    const r = await login(h, "bob", "bob-pw");
    const bob = { cookie: r.cookie!, csrf: r.body.csrfToken! };
    const asBob = (url: string, payload: unknown) =>
      h.app.inject({ method: "POST", url, cookies: { "__Host-sfm_session": bob.cookie }, headers: { "x-csrf-token": bob.csrf }, payload: payload as never });
    // Pretend step 1 is running on /home/Notes.
    const v = h.services.vaults as unknown as { jobs: Map<string, unknown>; jobRoots: Map<string, string> };
    v.jobs.set("job-x", { kind: "encrypt", running: true, done: 0, total: 1, bytesDone: 0, bytesTotal: 0 });
    v.jobRoots.set("job-x", "/home/Notes/Tax");
    void id;
    for (const [who, post] of [["alice", (u: string, b: unknown) => call("POST", u, b)], ["bob", asBob]] as const) {
      expect((await post("/api/files/list", { path: "/home/Notes/Tax" })).statusCode, who).toBe(503);
      expect((await post("/api/files/list", { path: "/home/NOTES/tax" })).statusCode, who).toBe(503);
      expect((await post("/api/files/uploads", { dest: "/home/Notes/Tax", name: "x.txt", size: 1 })).statusCode, who).toBe(503);
      expect((await post("/api/files/folder", { parent: "/home/Notes/Tax", name: "New" })).statusCode, who).toBe(503);
      expect((await post("/api/files/delete", { paths: ["/home/Notes/Tax/return 2024.pdf"] })).statusCode, who).toBe(503);
      expect((await post("/api/files/delete", { paths: ["/home/Notes"] })).statusCode, who).toBe(503);
      expect((await post("/api/files/rename", { path: "/home/Notes", name: "Renamed" })).statusCode, who).toBe(503);
    }
    const bobList = (await call("POST", "/api/files/list", { path: "/home/Notes" })).json() as { items: { name: string }[] };
    expect(bobList.items.map((i) => i.name)).toContain("Tax");
    const dl = await h.app.inject({ method: "GET", url: withRef(h, alice.cookie, "/api/files/download?path=/home/Notes/Tax/return%202024.pdf"), cookies: { "__Host-sfm_session": alice.cookie } });
    expect(dl.statusCode).toBe(503);
    v.jobs.delete("job-x");
    expect((await call("POST", "/api/files/list", { path: "/home/Notes/Tax" })).statusCode).toBe(200);
  });
});
