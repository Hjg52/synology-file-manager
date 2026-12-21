import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { auditEvents, trashSettings } from "../src/db/schema.js";
import { restoredName } from "../src/ops/trash.js";
import { login, makeHarness, type Harness } from "./helpers.js";

type Who = { cookie: string; csrf: string };
const DAY = 86_400;
const ago = (days: number) => Math.floor(Date.now() / 1000) - days * DAY;

describe("recently deleted", () => {
  let h: Harness;
  let alice: Who;

  beforeEach(async () => {
    h = await makeHarness();
    h.dsm.recycleBin = true;
    const r = await login(h, "alice", "alice-pw");
    alice = { cookie: r.cookie!, csrf: r.body.csrfToken! };
  });
  afterEach(async () => h.close());

  const call = (method: "GET" | "POST", url: string, payload?: unknown, w = alice) =>
    h.app.inject({ method, url, cookies: { "__Host-sfm_session": w.cookie }, headers: { "x-csrf-token": w.csrf }, ...(payload !== undefined ? { payload: payload as never } : {}) });
  const del = async (...paths: string[]) => {
    const { taskId } = (await call("POST", "/api/files/delete", { paths })).json() as { taskId: string };
    await call("GET", `/api/files/tasks/${taskId}`);
  };
  const restore = async (...paths: string[]) => {
    const r = await call("POST", "/api/files/trash/restore", { paths });
    expect(r.statusCode, r.body).toBe(200);
    return (r.json() as { results: { path: string; status: string; to?: string; message?: string }[] }).results;
  };
  const lockPrivate = async () =>
    ((await call("POST", "/api/files/locks", { path: "/docs/private", password: "open sesame", disguise: "Recipes" })).json() as { id: string }).id;
  const file = (name: string, days: number) => ({ name, isdir: false, size: 10, content: name, ctime: ago(days) });
  const dir = (name: string, days: number) => ({ name, isdir: true, ctime: ago(days) });

  describe("restore", () => {
    it("puts a file back where it was", async () => {
      await del("/docs/report.pdf");
      expect(h.dsm.find("/docs/report.pdf")).toBeUndefined();
      expect(await restore("/docs/#recycle/report.pdf")).toEqual([{ path: "/docs/#recycle/report.pdf", status: "restored", to: "/docs/report.pdf" }]);
      expect(h.dsm.find("/docs/report.pdf")?.content).toBe("%PDF");
      expect(h.dsm.find("/docs/#recycle/report.pdf")).toBeUndefined();
    });

    it("makes the folder again when it was deleted too", async () => {
      await del("/home/Notes/a.md");
      h.dsm.tree["/home"] = h.dsm.tree["/home"]!.filter((e) => e.name !== "Notes");
      delete h.dsm.tree["/home/Notes"];
      expect((await restore("/home/#recycle/Notes/a.md"))[0]!.status).toBe("restored");
      expect(h.dsm.find("/home/Notes/a.md")?.content).toBe("# a");
    });

    it("never overwrites: a taken name comes back as a copy", async () => {
      await del("/docs/report.pdf");
      h.dsm.tree["/docs"]!.push({ name: "report.pdf", isdir: false, size: 3, content: "new" }, { name: "report (restored).pdf", isdir: false, size: 3, content: "old" });
      expect(await restore("/docs/#recycle/report.pdf")).toMatchObject([{ status: "renamed", to: "/docs/report (restored 2).pdf" }]);
      expect(h.dsm.find("/docs/report.pdf")?.content).toBe("new");
      expect(h.dsm.find("/docs/report (restored).pdf")?.content).toBe("old");
      expect(h.dsm.find("/docs/report (restored 2).pdf")?.content).toBe("%PDF");
    });

    it("merges a folder that exists again, keeping what's there", async () => {
      h.dsm.tree["/home/Notes"]!.push({ name: "b.md", isdir: false, size: 1, content: "b" });
      await del("/home/Notes/a.md", "/home/Notes/b.md");
      h.dsm.tree["/home/Notes"]!.push({ name: "a.md", isdir: false, size: 1, content: "newer" });
      expect(await restore("/home/#recycle/Notes")).toMatchObject([{ status: "renamed", to: "/home/Notes" }]);
      expect(h.dsm.tree["/home/Notes"]!.map((e) => [e.name, e.content]).sort()).toEqual([["a (restored).md", "# a"], ["a.md", "newer"], ["b.md", "b"]]);
      expect(h.dsm.find("/home/#recycle/Notes")).toBeUndefined();
    });

    it("refuses anything outside the bin, and the bin itself", async () => {
      for (const p of ["/docs/report.pdf", "/docs/#recycle", "/docs/sub/#recycle/x"]) {
        expect((await call("POST", "/api/files/trash/restore", { paths: [p] })).statusCode).toBe(400);
      }
    });

    it("doesn't restore out of, or name, a locked folder", async () => {
      const id = await lockPrivate();
      await call("POST", `/api/files/locks/${id}/unlock`, { password: "open sesame" });
      await del("/docs/private/salary.xlsx");
      await call("POST", "/api/files/locks/lock-all", {});
      const [r] = await restore("/docs/#recycle/private/salary.xlsx");
      expect(r!.status).toBe("failed");
      expect(r!.message).not.toMatch(/private|salary|Recipes/i);
      expect(h.dsm.find("/docs/#recycle/private/salary.xlsx")).toBeTruthy();
      const log = await h.db.select().from(auditEvents);
      expect(JSON.stringify(log)).not.toMatch(/salary/);
    });

    it("needs a session, and DSM still decides", async () => {
      expect((await h.app.inject({ method: "POST", url: "/api/files/trash/restore", headers: { "x-csrf-token": "x" }, payload: { paths: ["/docs/#recycle/a"] } })).statusCode).toBe(401);
      await del("/docs/report.pdf");
      const b = await login(h, "bob", "bob-pw");
      const r = await call("POST", "/api/files/trash/restore", { paths: ["/docs/#recycle/report.pdf"] }, { cookie: b.cookie!, csrf: b.body.csrfToken! });
      expect((r.json() as { results: { status: string }[] }).results[0]!.status).toBe("failed");
      expect(h.dsm.find("/docs/#recycle/report.pdf")).toBeTruthy();
    });

    it("keeps names within 255 characters", () => {
      expect(restoredName("a.tar", 1, false)).toBe("a (restored).tar");
      expect(restoredName("v1.2", 1, true)).toBe("v1.2 (restored)");
      expect(restoredName("x".repeat(251) + ".txt", 2, false)).toHaveLength(255);
    });
  });

  describe("auto-empty timer", () => {
    const setDays = (days: number | null) => call("POST", "/api/files/trash/settings", { days });
    const makeDue = () => h.db.update(trashSettings).set({ lastRunAt: 0 }).where(eq(trashSettings.username, "alice"));
    const run = async () => {
      await makeDue();
      expect((await call("POST", "/api/files/trash/auto", {})).json()).toEqual({ started: true });
      // The run is over once a new one may start.
      await vi.waitFor(async () => {
        await makeDue();
        expect((await call("POST", "/api/files/trash/auto", {})).json()).toEqual({ started: true });
      });
    };
    const bin = () => Object.entries(h.dsm.tree).filter(([k]) => k.startsWith("/docs/#recycle")).flatMap(([k, v]) => v.map((e) => `${k}/${e.name}`.slice("/docs/#recycle/".length))).sort();

    beforeEach(() => {
      h.dsm.tree["/docs"]!.push(dir("#recycle", 1));
      h.dsm.tree["/docs/#recycle"] = [file("old.txt", 40), file("new.txt", 3), file("desktop.ini", 400), dir("whole-new", 2), dir("whole-old", 50), dir("mixed", 40)];
      // Deleted as a folder two days ago: its contents keep their old change times.
      h.dsm.tree["/docs/#recycle/whole-new"] = [file("ancient.txt", 900)];
      h.dsm.tree["/docs/#recycle/whole-old"] = [file("ancient.txt", 900)];
      // Something was added deep inside later; "mixed" itself still looks old.
      h.dsm.tree["/docs/#recycle/mixed"] = [file("gone.txt", 40), dir("sub", 1)];
      h.dsm.tree["/docs/#recycle/mixed/sub"] = [file("recent.txt", 1)];
    });

    it("is off by default and does nothing then", async () => {
      expect((await call("GET", "/api/files/trash/settings")).json()).toEqual({ days: null });
      expect((await call("POST", "/api/files/trash/auto", {})).json()).toEqual({ started: false });
      expect(h.dsm.find("/docs/#recycle/old.txt")).toBeTruthy();
    });

    it("counts without deleting", async () => {
      const before = bin();
      expect((await call("POST", "/api/files/trash/expired", { days: 30 })).json()).toEqual({ files: 3, bytes: 30, more: false });
      expect(bin()).toEqual(before);
    });

    it("waits a day after being switched on", async () => {
      expect((await setDays(30)).json()).toEqual({ days: 30 });
      expect((await call("POST", "/api/files/trash/auto", {})).json()).toEqual({ started: false });
    });

    it("removes only what is really old, and nothing outside the bin", async () => {
      const docs = h.dsm.tree["/docs"]!.map((e) => e.name);
      await setDays(30);
      await run();
      expect(bin()).toEqual(["desktop.ini", "mixed", "mixed/sub", "mixed/sub/recent.txt", "new.txt", "whole-new", "whole-new/ancient.txt"]);
      expect(h.dsm.tree["/docs"]!.map((e) => e.name)).toEqual(docs);
    });

    it("keeps items without a change time", async () => {
      h.dsm.tree["/docs/#recycle"] = [{ name: "unknown.txt", isdir: false, size: 1, ctime: 0 }];
      await setDays(7);
      await run();
      expect(bin()).toContain("unknown.txt");
    });

    it("leaves deleted items of locked folders alone, and doesn't count them", async () => {
      h.dsm.tree["/docs/#recycle"] = [dir("private", 90)];
      h.dsm.tree["/docs/#recycle/private"] = [file("salary.xlsx", 90)];
      await lockPrivate();
      const count = await call("POST", "/api/files/trash/expired", { days: 30 });
      expect(count.json()).toEqual({ files: 0, bytes: 0, more: false });
      await setDays(30);
      await run();
      expect(bin()).toContain("private/salary.xlsx");
    });

    it("can be switched off, is per account, and refuses very short times", async () => {
      await setDays(30);
      const b = await login(h, "bob", "bob-pw");
      expect((await call("GET", "/api/files/trash/settings", undefined, { cookie: b.cookie!, csrf: b.body.csrfToken! })).json()).toEqual({ days: null });
      await setDays(null);
      expect((await call("GET", "/api/files/trash/settings")).json()).toEqual({ days: null });
      expect((await setDays(1)).statusCode).toBe(400);
    });
  });
});

describe("batch rename", () => {
  let h: Harness;
  let alice: Who;
  beforeEach(async () => {
    h = await makeHarness();
    const r = await login(h, "alice", "alice-pw");
    alice = { cookie: r.cookie!, csrf: r.body.csrfToken! };
    h.dsm.tree["/docs"] = ["a.txt", "b.txt", "c.txt", "Taken.txt"].map((name) => ({ name, isdir: false, size: 1, content: name }));
    h.dsm.tree["/docs"].push({ name: "folder", isdir: true }, { name: "private", isdir: true });
    h.dsm.tree["/docs/folder"] = [];
  });
  afterEach(async () => h.close());
  const send = (items: { path: string; name: string }[], dryRun: boolean) =>
    h.app.inject({ method: "POST", url: "/api/files/rename-batch", cookies: { "__Host-sfm_session": alice.cookie }, headers: { "x-csrf-token": alice.csrf }, payload: { items, dryRun } });
  const statuses = async (items: { path: string; name: string }[], dryRun: boolean) => {
    const r = await send(items, dryRun);
    expect(r.statusCode, r.body).toBe(200);
    return (r.json() as { results: { status: string }[] }).results.map((x) => x.status);
  };
  const names = () => h.dsm.tree["/docs"]!.map((e) => e.name);

  const mixed = [
    { path: "/docs/a.txt", name: "1.txt" },
    { path: "/docs/b.txt", name: "taken.TXT" }, // exists, differs only in case
    { path: "/docs/c.txt", name: "1.txt" }, // same as the first one's new name
    { path: "/docs/Taken.txt", name: "Taken.txt" },
    { path: "/docs/folder", name: "x" },
    { path: "/docs/nope.txt", name: "y.txt" },
  ];

  it("previews without changing anything", async () => {
    const before = names();
    expect(await statuses(mixed, true)).toEqual(["ok", "taken", "taken", "same", "folder", "missing"]);
    expect(names()).toEqual(before);
    expect(h.dsm.requests.some((r) => r.params.get("api") === "SYNO.FileStation.Rename")).toBe(false);
  });

  it("applies exactly what the preview said, skipping clashes", async () => {
    expect(await statuses(mixed, false)).toEqual(["renamed", "taken", "taken", "same", "folder", "missing"]);
    expect(names().sort()).toEqual(["1.txt", "Taken.txt", "b.txt", "c.txt", "folder", "private"].sort());
    expect(h.dsm.find("/docs/1.txt")?.content).toBe("a.txt");
  });

  it("doesn't chain into a name that another file in the batch is giving up", async () => {
    expect(await statuses([{ path: "/docs/a.txt", name: "z.txt" }, { path: "/docs/b.txt", name: "a.txt" }], false)).toEqual(["renamed", "taken"]);
  });

  it("allows changing only the case, and reports bad names per file", async () => {
    expect(await statuses([{ path: "/docs/a.txt", name: "A.txt" }, { path: "/docs/b.txt", name: "../b.txt" }, { path: "/docs/c.txt", name: "" }], false)).toEqual(["renamed", "invalid", "invalid"]);
    expect(names()).toContain("A.txt");
  });

  it("refuses files in a locked folder", async () => {
    h.dsm.tree["/docs/private"] = [{ name: "s.txt", isdir: false }];
    await h.services.locks.create("alice", "/docs/private", "open sesame", null);
    expect((await send([{ path: "/docs/private/s.txt", name: "t.txt" }], false)).statusCode).toBe(423);
  });

  it("handles 500 long paths, and favourites follow the new name", async () => {
    const auth = { cookies: { "__Host-sfm_session": alice.cookie }, headers: { "x-csrf-token": alice.csrf } };
    await h.app.inject({ method: "POST", url: "/api/files/favourites", ...auth, payload: { path: "/docs/a.txt", isDir: false } });
    const many = Array.from({ length: 499 }, (_, i) => ({ path: `/docs/${"n".repeat(200)}${i}`, name: `${"m".repeat(200)}${i}` }));
    expect((await statuses([{ path: "/docs/a.txt", name: "new.txt" }, ...many], false))[0]).toBe("renamed");
    const fav = await h.app.inject({ method: "GET", url: "/api/files/favourites", ...auth });
    expect((fav.json() as { items: { path: string }[] }).items.map((i) => i.path)).toEqual(["/docs/new.txt"]);
  });
});
