import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { login, makeHarness, type Harness } from "./helpers.js";

describe("storage dashboard", () => {
  let h: Harness;
  let alice: { cookie: string; csrf: string };
  beforeEach(async () => {
    h = await makeHarness();
    const r = await login(h, "alice", "alice-pw");
    alice = { cookie: r.cookie!, csrf: r.body.csrfToken! };
    h.dsm.tree["/home"]!.push({ name: "movie.mkv", isdir: false, size: 300 * 1024 * 1024, content: "x" }, { name: "Secret", isdir: true });
    h.dsm.tree["/home/Secret"] = [{ name: "huge-private.iso", isdir: false, size: 900 * 1024 * 1024, content: "x" }];
    h.dsm.tree["/home/Notes"]!.push({ name: "scan.pdf", isdir: false, size: 150 * 1024 * 1024, content: "x" });
  });
  afterEach(async () => h.close());

  const call = (method: "GET" | "POST", url: string, payload?: unknown, who = alice) =>
    h.app.inject({ method, url, cookies: { "__Host-sfm_session": who.cookie }, headers: { "x-csrf-token": who.csrf }, ...(payload !== undefined ? { payload: payload as never } : {}) });

  it("groups shares by volume with free and total space", async () => {
    const r = await call("GET", "/api/files/storage/volumes");
    expect(r.statusCode).toBe(200);
    const vols = r.json().volumes as { shares: string[]; free: number; total: number }[];
    expect(vols).toHaveLength(2);
    expect(vols[0]).toMatchObject({ total: 4e12, free: 1.5e12 });
    expect(vols.flatMap((v) => v.shares).sort()).toEqual(["docs", "home", "media"]);
    expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("measures a folder with DSM's DirSize", async () => {
    const { id } = (await call("POST", "/api/files/storage/measure", { path: "/home/Notes" })).json() as { id: string };
    const st = (await call("GET", `/api/files/storage/measure/${id}`)).json();
    expect(st).toMatchObject({ finished: true, files: 2, size: 3 + 150 * 1024 * 1024 });
    expect((await call("GET", `/api/files/storage/measure/${id}`)).statusCode).toBe(404);
    expect((await call("POST", "/api/files/storage/measure", { path: "/../etc" })).statusCode).toBe(400);
  });

  it("lists the biggest files, leaving out anything in a locked folder", async () => {
    const lock = await call("POST", "/api/files/locks", { path: "/home/Secret", password: "pw-secret", disguise: "Misc" });
    expect(lock.statusCode).toBe(200);
    const { id } = (await call("POST", "/api/files/storage/big", { path: "/home", minMb: 100 })).json() as { id: string };
    const r = (await call("GET", `/api/files/storage/big/${id}`)).json() as { finished: boolean; items: { name: string; size: number; ref: string }[] };
    expect(r.finished).toBe(true);
    expect(r.items.map((i) => i.name)).toEqual(["movie.mkv", "scan.pdf"]);
    expect(r.items[0]!.ref).toBeTruthy();
    expect(JSON.stringify(r)).not.toMatch(/Secret|huge-private/);
  });

  it("keeps tasks private to the session and needs sign-in", async () => {
    const { id } = (await call("POST", "/api/files/storage/measure", { path: "/home" })).json() as { id: string };
    const b = await login(h, "bob", "bob-pw");
    expect((await call("GET", `/api/files/storage/measure/${id}`, undefined, { cookie: b.cookie!, csrf: b.body.csrfToken! })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: "/api/files/storage/volumes" })).statusCode).toBe(401);
  });
});
