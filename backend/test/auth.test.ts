import { afterEach, beforeEach, describe, expect, it } from "vitest";
import pino from "pino";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/client.js";
import { authed, login, makeHarness, type Harness } from "./helpers.js";

describe("DSM authentication", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => h.close());

  it("signs in with valid DSM credentials and sets a hardened session cookie", async () => {
    const { res, body } = await login(h, "alice", "alice-pw");
    expect(res.statusCode).toBe(200);
    expect(body).toMatchObject({ authenticated: true, username: "alice" });
    expect(body.csrfToken).toBeTypeOf("string");

    const c = res.cookies.find((x) => x.name === "__Host-sfm_session")!;
    expect(c.httpOnly).toBe(true);
    expect(c.secure).toBe(true);
    expect(c.sameSite).toBe("Strict");
    expect(c.path).toBe("/");
    expect(c.domain).toBeUndefined();

    // The DSM sid must never reach the browser.
    const sid = h.dsm.sidFor("alice")!;
    expect(sid).toBeDefined();
    expect(res.body).not.toContain(sid);
    expect(c.value).not.toContain(sid);
    expect(JSON.stringify(res.headers)).not.toContain(sid);
  });

  it("lists this account's signed-in devices and can end another one", async () => {
    const phone = await h.app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-csrf-token": "login", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1" }, payload: { username: "alice", password: "alice-pw" } });
    const phoneCookie = phone.cookies.find((c) => c.name === "__Host-sfm_session")!.value;
    const pc = await login(h, "alice", "alice-pw");
    await login(h, "bob", "bob-pw");
    const csrf = pc.body.csrfToken!;
    const list = await h.app.inject({ method: "GET", url: "/api/auth/sessions", ...authed(pc.cookie!) });
    const items = (list.json() as { items: { ref: string; device: string; current: boolean }[] }).items;
    expect(items).toHaveLength(2); // bob's isn't shown
    const other = items.find((i) => !i.current)!;
    expect(other.device).toBe("iPhone · Safari · password");
    expect(JSON.stringify(items)).not.toMatch(/Mozilla|127\.0\.0\.1/);
    // Can't end your own this way, can't end someone else's.
    const mine = items.find((i) => i.current)!;
    expect((await h.app.inject({ method: "POST", url: `/api/auth/sessions/${mine.ref}/end`, ...authed(pc.cookie!, csrf) })).statusCode).toBe(400);
    expect((await h.app.inject({ method: "POST", url: `/api/auth/sessions/${other.ref}/end`, ...authed(pc.cookie!, "bad") })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "POST", url: `/api/auth/sessions/${other.ref}/end`, ...authed(pc.cookie!, csrf) })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(phoneCookie) })).statusCode).toBe(401);
    expect((await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(pc.cookie!) })).statusCode).toBe(200);
  });

  it("sends credentials to DSM in a POST body, never in the URL", async () => {
    await login(h, "alice", "alice-pw");
    const authReq = h.dsm.requests.find((r) => r.params.get("method") === "login")!;
    expect(authReq.method).toBe("POST");
    expect(authReq.url).not.toContain("alice-pw");
    expect(authReq.params.get("passwd")).toBe("alice-pw");
    expect(authReq.params.get("format")).toBe("sid");
  });

  it("uses the API version discovered via SYNO.API.Info, capped at the version we support", async () => {
    await login(h, "alice", "alice-pw");
    const authReq = h.dsm.requests.find((r) => r.params.get("method") === "login")!;
    expect(authReq.params.get("version")).toBe("6"); // DSM offers 7, we support up to 6
    // No SynoToken: live DSM rejected follow-up calls (119) when one was issued.
    expect(authReq.params.get("enable_syno_token")).toBeNull();
  });

  it("falls back to an older Auth version without v6-only parameters", async () => {
    h.dsm.authMaxVersion = 3;
    const { res } = await login(h, "alice", "alice-pw");
    expect(res.statusCode).toBe(200);
    const authReq = h.dsm.requests.find((r) => r.params.get("method") === "login")!;
    expect(authReq.params.get("version")).toBe("3");
    expect(authReq.params.get("enable_syno_token")).toBeNull();
  });

  it("rejects a wrong password without creating a session", async () => {
    const { res, cookie, body } = await login(h, "alice", "nope");
    expect(res.statusCode).toBe(401);
    expect(body.error?.code).toBe("INVALID_CREDENTIALS");
    expect(cookie).toBeUndefined();
    expect(await h.services.sessions!.count()).toBe(0);
  });

  it("rejects an unknown account with the same error as a wrong password", async () => {
    const { res, body } = await login(h, "mallory", "x");
    expect(res.statusCode).toBe(401);
    expect(body.error?.code).toBe("INVALID_CREDENTIALS");
  });

  it("asks for an OTP when DSM requires 2-step verification, then accepts a valid code", async () => {
    const first = await login(h, "carol", "carol-pw");
    expect(first.res.statusCode).toBe(401);
    expect(first.body.error?.code).toBe("OTP_REQUIRED");
    expect(first.cookie).toBeUndefined();

    const bad = await login(h, "carol", "carol-pw", "000000");
    expect(bad.body.error?.code).toBe("OTP_INVALID");

    const ok = await login(h, "carol", "carol-pw", "123456");
    expect(ok.res.statusCode).toBe(200);
    expect(ok.cookie).toBeDefined();
  });

  it("validates login input", async () => {
    const res = await h.app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-csrf-token": "login" }, payload: { username: "", password: "" } });
    expect(res.statusCode).toBe(400);
    const otp = await login(h, "carol", "carol-pw", "12ab");
    expect(otp.res.statusCode).toBe(400);
  });

  it("blocks login requests without the anti-CSRF header", async () => {
    const res = await h.app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alice", password: "alice-pw" } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("CSRF_FAILED");
    expect(h.dsm.requests.some((r) => r.params.get("method") === "login")).toBe(false);
  });

  it("blocks cross-origin mutating requests", async () => {
    const res = await h.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "x-csrf-token": "login", origin: "https://evil.example" },
      payload: { username: "alice", password: "alice-pw" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("locks an account after repeated failures, before DSM auto-block can trigger", async () => {
    const threshold = h.services.config.ACCOUNT_LOCKOUT_THRESHOLD;
    for (let i = 0; i < threshold; i++) await login(h, "bob", "wrong");
    const dsmCallsBefore = h.dsm.requests.filter((r) => r.params.get("method") === "login").length;
    const locked = await login(h, "bob", "bob-pw");
    expect(locked.res.statusCode).toBe(429);
    expect(locked.body.error?.code).toBe("TOO_MANY_ATTEMPTS");
    // The locked attempt is not forwarded to DSM.
    expect(h.dsm.requests.filter((r) => r.params.get("method") === "login").length).toBe(dsmCallsBefore);

    h.clock.now += h.services.config.ACCOUNT_LOCKOUT_MINUTES * 60_000 + 1;
    const after = await login(h, "bob", "bob-pw");
    expect(after.res.statusCode).toBe(200);
  });

  it("rate-limits login attempts per client IP", async () => {
    const limit = h.services.config.LOGIN_RATE_LIMIT_PER_MINUTE;
    const users = ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10", "u11", "u12"];
    let last = 0;
    for (let i = 0; i <= limit; i++) last = (await login(h, users[i % users.length]!, "x")).res.statusCode;
    expect(last).toBe(429);
  });

  it("reports a clear error when DSM is unreachable", async () => {
    await h.dsm.stop();
    const { res, body } = await login(h, "alice", "alice-pw");
    expect(res.statusCode).toBe(502);
    expect(body.error?.code).toBe("DSM_UNREACHABLE");
    await h.dsm.start(); // so close() works
  });

  it("the very first File Station call after login succeeds (live DS223 regression: 119)", async () => {
    const { cookie } = await login(h, "alice", "alice-pw");
    const info = await h.app.inject({ method: "GET", url: "/api/files/info", ...authed(cookie!) });
    expect(info.statusCode).toBe(200);
    const shares = await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(cookie!) });
    expect(shares.statusCode).toBe(200);
  });

  it("logout ends the DSM session and the app session", async () => {
    const { cookie, body } = await login(h, "alice", "alice-pw");
    const sid = h.dsm.sidFor("alice")!;
    const res = await h.app.inject({ method: "POST", url: "/api/auth/logout", ...authed(cookie!, body.csrfToken) });
    expect(res.statusCode).toBe(200);
    expect(h.dsm.sessions.has(sid)).toBe(false);
    const after = await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(cookie!) });
    expect(after.statusCode).toBe(401);
  });

  it("logout requires the session-bound CSRF token", async () => {
    const { cookie } = await login(h, "alice", "alice-pw");
    const res = await h.app.inject({ method: "POST", url: "/api/auth/logout", ...authed(cookie!, "forged") });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("CSRF_FAILED");
  });
});

describe("unconfigured app", () => {
  it("starts, reports what is missing, and refuses login", async () => {
    const config = loadConfig({ NODE_ENV: "test", LOG_LEVEL: "fatal" });
    const db = openDb(":memory:");
    const { app } = await buildApp({ config, db, logger: pino({ level: "silent" }), lockKey: Buffer.alloc(32, 7) });
    const status = await app.inject({ method: "GET", url: "/api/system/status" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ configured: false, dsm: { reachable: false } });
    expect(status.json().issues.join(" ")).toContain("DSM_URL");
    expect(status.json().issues.join(" ")).toContain("SESSION_SECRET");

    const res = await app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-csrf-token": "x" }, payload: { username: "a", password: "b" } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("NOT_CONFIGURED");
    await app.close();
    db.$client.close();
  });
});
