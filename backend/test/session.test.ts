import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessions } from "../src/db/schema.js";
import { authed, login, makeHarness, type Harness, listAs } from "./helpers.js";

describe("session handling", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ SESSION_IDLE_MINUTES: "30", SESSION_ABSOLUTE_HOURS: "12" });
  });
  afterEach(async () => h.close());

  it("reports the current session and a CSRF token", async () => {
    const { cookie, body } = await login(h, "alice", "alice-pw");
    const res = await h.app.inject({ method: "GET", url: "/api/auth/session", ...authed(cookie!) });
    expect(res.json()).toMatchObject({ authenticated: true, username: "alice", csrfToken: body.csrfToken });
    const anon = await h.app.inject({ method: "GET", url: "/api/auth/session" });
    expect(anon.json()).toMatchObject({ authenticated: false });
  });

  it("stores neither the raw cookie value nor the DSM sid in plaintext", async () => {
    const { cookie } = await login(h, "alice", "alice-pw");
    const sid = h.dsm.sidFor("alice")!;
    const rows = await h.db.select().from(sessions);
    expect(rows).toHaveLength(1);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(sid);
    expect(dump).not.toContain(cookie!);
    expect(dump).not.toContain("alice-pw");
  });

  it("expires idle sessions and logs them out of DSM", async () => {
    const { cookie } = await login(h, "alice", "alice-pw");
    const sid = h.dsm.sidFor("alice")!;
    h.clock.now += 31 * 60_000;
    const res = await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(cookie!) });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("SESSION_EXPIRED");
    await new Promise((r) => setTimeout(r, 50)); // logout is fire-and-forget
    expect(h.dsm.sessions.has(sid)).toBe(false);
  });

  it("background sweep removes expired sessions and returns them for DSM logout", async () => {
    await login(h, "alice", "alice-pw");
    await login(h, "bob", "bob-pw");
    expect(await h.services.sessions!.sweep()).toHaveLength(0);
    h.clock.now += 31 * 60_000;
    const swept = await h.services.sessions!.sweep();
    expect(swept.map((s) => s.username).sort()).toEqual(["alice", "bob"]);
    expect(swept.every((s) => s.dsm?.sid.startsWith("sid-"))).toBe(true);
    expect(await h.services.sessions!.count()).toBe(0);
  });

  it("keeps active sessions alive but enforces the absolute lifetime", async () => {
    const { cookie } = await login(h, "alice", "alice-pw");
    const statuses: number[] = [];
    for (let i = 1; i <= 30; i++) {
      h.clock.now += 25 * 60_000; // always within the 30-minute idle window
      const res = await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(cookie!) });
      statuses.push(res.statusCode);
    }
    // 28 x 25 min = 11h40m (alive); 29 x 25 min = 12h05m (past the 12h limit).
    expect(statuses.slice(0, 28).every((s) => s === 200)).toBe(true);
    expect(statuses[28]).toBe(401);
  });

  it("ends the app session when DSM reports the DSM session expired", async () => {
    const { cookie } = await login(h, "alice", "alice-pw");
    h.dsm.expireAll();
    const res = await listAs(h, cookie!, { path: "/home" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("SESSION_EXPIRED");
    expect(res.headers["clear-site-data"]).toBe('"cache"');
    expect(res.cookies.find((c) => c.name === "__Host-sfm_session")?.value).toBe("");
    expect(await h.services.sessions!.count()).toBe(0);
  });

  it("treats sessions as invalid if SESSION_SECRET changes", async () => {
    const { cookie } = await login(h, "alice", "alice-pw");
    const { SessionStore } = await import("../src/sessions/store.js");
    const { SessionCrypto } = await import("../src/sessions/crypto.js");
    const other = new SessionStore(h.db, new SessionCrypto("a-completely-different-secret-value-123456"), { idleMs: 1e9, absoluteMs: 1e9 });
    expect((await other.get(cookie)).status).toBe("expired");
  });

  it("replaces the previous session when signing in again in the same browser", async () => {
    const first = await login(h, "alice", "alice-pw");
    const firstSid = h.dsm.sidFor("alice")!;
    const second = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "x-csrf-token": "login" },
      cookies: { "__Host-sfm_session": first.cookie! },
      payload: { username: "bob", password: "bob-pw" },
    });
    expect(second.statusCode).toBe(200);
    expect(await h.services.sessions!.count()).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(h.dsm.sessions.has(firstSid)).toBe(false);
  });
});
