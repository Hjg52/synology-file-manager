import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScanStatus } from "../src/ops/duplicates.js";
import { login, makeHarness, type Harness } from "./helpers.js";

type Who = { cookie: string; csrf: string };
type Group = { id: number; files: { name: string; path: string; ref: string; size: number }[] };

const file = (name: string, content: string) => ({ name, isdir: false, size: content.length, content });

describe("duplicate finder", () => {
  let h: Harness;
  let alice: Who;
  const signIn = async (u: string): Promise<Who> => {
    const r = await login(h, u, `${u}-pw`);
    return { cookie: r.cookie!, csrf: r.body.csrfToken! };
  };
  const setup = async (duplicates: { pollMs?: number; maxFiles?: number } = {}) => {
    h = await makeHarness({}, { duplicates: { pollMs: 2, ...duplicates } });
    alice = await signIn("alice");
    h.dsm.tree["/home"] = [file("a.jpg", "same-picture"), file("b.jpg", "diff-picture"), file("only.txt", "unique size here"), file("empty1", ""), file("empty2", ""), { name: "Trip", isdir: true }, { name: "Secret", isdir: true }];
    h.dsm.tree["/home/Trip"] = [file("a copy.jpg", "same-picture"), file("clip.mp4", "a longer video file"), file("clip2.mp4", "a longer video file")];
    h.dsm.tree["/home/Secret"] = [file("hidden.jpg", "same-picture"), file("hidden2.txt", "unique size here")];
  };
  beforeEach(() => setup());
  afterEach(async () => h.close());

  const call = (method: "GET" | "POST", url: string, payload?: unknown, who = alice) =>
    h.app.inject({ method, url: `/api/files${url}`, cookies: { "__Host-sfm_session": who.cookie }, headers: { "x-csrf-token": who.csrf }, ...(payload !== undefined ? { payload: payload as never } : {}) });
  const start = async (path = "/home") => {
    const r = await call("POST", "/duplicates", { path });
    expect(r.statusCode, r.body).toBe(200);
    return (r.json() as { id: string }).id;
  };
  const status = async (id: string) => (await call("GET", `/duplicates/${id}`)).json() as ScanStatus;
  const groups = async (id: string, q = "") => (await call("GET", `/duplicates/${id}/groups${q}`)).json() as { groups: Group[]; next: number };
  const scan = async (path?: string) => {
    const id = await start(path);
    await h.services.duplicates!.settled();
    return id;
  };
  const paths = (r: { groups: Group[] }) => r.groups.map((g) => g.files.map((f) => f.path));
  const lock = async (path = "/home/Secret") => {
    const r = await call("POST", "/locks", { path, password: "pw-secret", disguise: "Misc" });
    expect(r.statusCode, r.body).toBe(200);
    return (r.json() as { id: string }).id;
  };

  it("groups identical files, biggest first, and only hashes files of the same size", async () => {
    const id = await scan();
    expect(paths(await groups(id))).toEqual([
      ["/home/Trip/clip.mp4", "/home/Trip/clip2.mp4"],
      ["/home/only.txt", "/home/Secret/hidden2.txt"],
      ["/home/a.jpg", "/home/Secret/hidden.jpg", "/home/Trip/a copy.jpg"],
    ]);
    expect(await status(id)).toMatchObject({ state: "done", files: 9, groups: 3, copies: 4, wasted: 19 + 16 + 24, skipped: 0, partial: false });
    expect(h.dsm.md5Paths).not.toContain("/home/empty1");
  });

  it("doesn't hash a file whose size is unique", async () => {
    h.dsm.tree["/home/Secret"] = [];
    await scan();
    expect(h.dsm.md5Paths).not.toContain("/home/only.txt");
    expect(h.dsm.md5Paths).toHaveLength(5);
  });

  it("changes nothing on the NAS", async () => {
    const before = structuredClone(h.dsm.tree);
    h.dsm.requests.length = 0;
    await scan();
    expect(h.dsm.tree).toEqual(before);
    const used = new Set(h.dsm.requests.map((r) => r.params.get("api")));
    expect([...used].sort()).toEqual(["SYNO.FileStation.MD5", "SYNO.FileStation.Search"]);
  });

  it("leaves out locked folders: no names, no counts, no hashing", async () => {
    await lock();
    const id = await scan();
    const st = await call("GET", `/duplicates/${id}`);
    const g = await call("GET", `/duplicates/${id}/groups`);
    expect(st.body + g.body).not.toMatch(/Secret|hidden|Misc/);
    // Same numbers as if the folder didn't exist.
    expect(st.json()).toMatchObject({ files: 7, groups: 2, copies: 2, skipped: 0 });
    expect(h.dsm.md5Paths.some((p) => p.includes("Secret"))).toBe(false);
    expect((await call("POST", "/duplicates", { path: "/home/Secret" })).statusCode).toBe(423);
    expect((await call("POST", "/duplicates", { path: "/home/SECRET" })).statusCode).toBe(423);
  });

  it("hides results from a folder locked after the check", async () => {
    const id = await scan();
    await lock();
    const st = await call("GET", `/duplicates/${id}`);
    const g = await call("GET", `/duplicates/${id}/groups`);
    expect(st.body + g.body).not.toMatch(/Secret|hidden/);
    expect(st.json()).toMatchObject({ groups: 2, copies: 2 });
  });

  it("leaves out encrypted folders, unlocked or not, and refuses to start in one", async () => {
    const lockId = await lock();
    const pw = { password: "pw-secret" };
    expect((await call("POST", `/locks/${lockId}/unlock`, pw)).statusCode).toBe(200);
    expect((await call("POST", `/locks/${lockId}/encrypt`, pw)).statusCode).toBe(200);
    await expect.poll(async () => ((await call("GET", `/locks/${lockId}/status`)).json() as { state: string }).state, { timeout: 10_000 }).toBe("copies");
    // The originals are still there next to the encrypted copies.
    const id = await scan();
    expect(JSON.stringify(await groups(id)) + JSON.stringify(await status(id))).not.toMatch(/Secret|hidden|\.sfm/);
    expect(await status(id)).toMatchObject({ files: 7, groups: 2 });
    expect((await call("POST", "/duplicates", { path: "/home/Secret" })).statusCode).toBe(400);
  });

  it("leaves out the Recycle Bin and DSM's own folders", async () => {
    for (const d of ["#recycle", "#snapshot", "@eaDir"]) h.dsm.tree[`/home/${d}`] = [file("a.jpg", "same-picture")];
    const id = await scan();
    expect(JSON.stringify(await groups(id))).not.toMatch(/#recycle|#snapshot|@eaDir/);
    expect((await call("POST", "/duplicates", { path: "/home/#recycle" })).statusCode).toBe(400);
  });

  it("uses the caller's own DSM permissions and keeps results to the session", async () => {
    const bob = await signIn("bob");
    const denied = (await call("POST", "/duplicates", { path: "/docs" }, bob)).json() as { id: string };
    await h.services.duplicates!.settled();
    expect((await call("GET", `/duplicates/${denied.id}`, undefined, bob)).json()).toMatchObject({ state: "error", files: 0, error: { code: "FORBIDDEN" } });
    const id = await scan();
    for (const [m, u, body] of [["GET", ""], ["GET", "/groups"], ["POST", "/check", { paths: ["/home/a.jpg"] }], ["POST", "/stop", {}]] as const) {
      expect((await call(m, `/duplicates/${id}${u}`, body, bob)).statusCode).toBe(404);
    }
    expect((await h.app.inject({ method: "GET", url: `/api/files/duplicates/${id}` })).statusCode).toBe(401);
    expect((await call("POST", "/duplicates", { path: "/../etc" })).statusCode).toBe(400);
  });

  it("skips a file the NAS won't compare and carries on", async () => {
    h.dsm.md5Fails.add("/home/Secret/hidden.jpg");
    const id = await scan();
    expect(await status(id)).toMatchObject({ state: "done", skipped: 1, groups: 3, copies: 3 });
  });

  it("ends the check when the NAS session ends", async () => {
    h.dsm.md5Hold = true;
    const id = await start();
    await expect.poll(() => h.dsm.md5Requests).toBeGreaterThan(0);
    h.dsm.expireAll();
    await h.services.duplicates!.settled();
    expect(h.services.duplicates!["scans"].get(id)).toMatchObject({ state: "error", error: { code: "SESSION_EXPIRED" } });
  });

  it("forgets finished results after a while", async () => {
    const id = await scan();
    h.clock.now += 20 * 60_000;
    h.services.duplicates!.sweep();
    expect((await call("GET", `/duplicates/${id}`)).statusCode).toBe(200);
    h.clock.now += 31 * 60_000;
    h.services.duplicates!.sweep();
    expect(h.services.duplicates!["scans"].size).toBe(0);
  });

  it("pages through groups", async () => {
    const id = await scan();
    const one = await groups(id, "?limit=2");
    expect(one.groups).toHaveLength(2);
    const two = await groups(id, `?limit=2&offset=${one.next}`);
    expect(two.groups).toHaveLength(1);
    expect(two.next).toBe(3);
  });

  it("checks the biggest files when there are too many", async () => {
    await h.close();
    await setup({ maxFiles: 2 });
    const id = await scan();
    expect(await status(id)).toMatchObject({ partial: true, files: 2, groups: 1 });
    expect(paths(await groups(id))).toEqual([["/home/Trip/clip.mp4", "/home/Trip/clip2.mp4"]]);
  });

  it("stops hashing when stopped, replaced, signed out or the page reloads", async () => {
    h.dsm.md5Hold = true;
    const a = await start();
    await expect.poll(() => h.dsm.md5Requests).toBeGreaterThan(0);
    expect((await call("POST", `/duplicates/${a}/stop`, {})).statusCode).toBe(200);
    await h.services.duplicates!.settled();
    expect((await call("GET", `/duplicates/${a}`)).statusCode).toBe(404);
    const b = await start();
    const c = await start();
    expect((await call("GET", `/duplicates/${b}`)).statusCode).toBe(404);
    await call("POST", "/locks/lock-all", {});
    expect((await call("GET", `/duplicates/${c}`)).statusCode).toBe(404);
    await start();
    await h.app.inject({ method: "POST", url: "/api/auth/logout", cookies: { "__Host-sfm_session": alice.cookie }, headers: { "x-csrf-token": alice.csrf } });
    // Would hang here if a check were still waiting on the NAS.
    await h.services.duplicates!.settled();
  });

  it("panic ends checks on every device of the account", async () => {
    h.dsm.md5Hold = true;
    await start();
    const other = await signIn("alice");
    await h.app.inject({ method: "POST", url: "/api/auth/panic", cookies: { "__Host-sfm_session": other.cookie }, headers: { "x-csrf-token": other.csrf } });
    await h.services.duplicates!.settled();
  });

  describe("check before deleting", () => {
    const check = async (id: string, p: string[]) => call("POST", `/duplicates/${id}/check`, { paths: p });

    it("passes when a copy stays, and refuses to remove every copy", async () => {
      const id = await scan();
      expect((await check(id, ["/home/Trip/clip2.mp4", "/home/a.jpg"])).statusCode).toBe(200);
      expect((await check(id, ["/home/Trip/clip2.mp4", "/home/Trip/clip.mp4"])).statusCode).toBe(409);
      expect((await check(id, ["/home/b.jpg"])).statusCode).toBe(400);
    });

    it("refuses when a file, or the copy that would stay, has changed or gone", async () => {
      const id = await scan();
      const clip = h.dsm.find("/home/Trip/clip.mp4")!;
      clip.mtime = 1800000000;
      expect((await check(id, ["/home/Trip/clip.mp4"])).statusCode).toBe(409);
      const kept = await check(id, ["/home/Trip/clip2.mp4"]);
      expect(kept.statusCode).toBe(409);
      expect(kept.body).toContain("The copy that would stay has changed");
      h.dsm.tree["/home/Trip"] = h.dsm.tree["/home/Trip"]!.filter((e) => e.name !== "clip.mp4");
      expect((await check(id, ["/home/Trip/clip2.mp4"])).statusCode).toBe(409);
    });

    it("doesn't count a copy in a folder locked since as the one that stays", async () => {
      const id = await scan();
      await lock();
      const r = await check(id, ["/home/a.jpg", "/home/Trip/a copy.jpg"]);
      expect(r.statusCode).toBe(409);
      expect(r.body).not.toMatch(/Secret|hidden/);
    });
  });
});
