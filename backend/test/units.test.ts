import { describe, expect, it } from "vitest";
import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from "jose";
import { loadConfig } from "../src/config.js";
import { contentDisposition, validateDsmPath } from "../src/security/paths.js";
import { SessionCrypto } from "../src/sessions/crypto.js";
import { LoginThrottle } from "../src/security/throttle.js";
import { mapAuthError, mapFileStationError } from "../src/synology/errors.js";
import { authed, login, makeHarness } from "./helpers.js";
import { pushWeight, WeightedGate } from "../src/ops/uploads.js";

describe("path validation", () => {
  it.each([
    ["/home", "/home"],
    ["/home/", "/home"],
    ["/home/Photos/2024", "/home/Photos/2024"],
    ["/home/naïve file (1).txt", "/home/naïve file (1).txt"],
  ])("accepts %s", (input, out) => {
    expect(validateDsmPath(input)).toEqual({ ok: true, path: out });
  });
  it.each(["", "home", "/", "//", "/home/..", "/home/../etc", "/./home", "/home//x", "C:\\x", "/home/a\u0000b", "/home/a\nb", "/" + "a".repeat(300)])(
    "rejects %j",
    (input) => {
      expect(validateDsmPath(input).ok).toBe(false);
    },
  );
});

describe("content disposition", () => {
  it("cannot be broken out of by hostile names", () => {
    const v = contentDisposition('evil";\r\nSet-Cookie: x=1.txt');
    expect(v).not.toMatch(/[\r\n]/);
    expect(v.startsWith('attachment; filename="evil_;Set-Cookie: x=1.txt"')).toBe(true);
  });
  it("encodes unicode with RFC 5987", () => {
    expect(contentDisposition("résumé.pdf")).toBe(`attachment; filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`);
  });
});

describe("session crypto", () => {
  const c = new SessionCrypto("x".repeat(40));
  it("round-trips and detects tampering", () => {
    const enc = c.encrypt("hello");
    expect(c.decrypt(enc)).toBe("hello");
    const parts = enc.split(".");
    parts[2] = Buffer.from("HELLO").toString("base64url");
    expect(c.decrypt(parts.join("."))).toBeNull();
    expect(c.decrypt("garbage")).toBeNull();
  });
  it("binds CSRF tokens to the session id", () => {
    const t = c.csrfToken("s1");
    expect(c.verifyCsrf("s1", t)).toBe(true);
    expect(c.verifyCsrf("s2", t)).toBe(false);
    expect(c.verifyCsrf("s1", undefined)).toBe(false);
  });
  it("generates high-entropy ids", () => {
    expect(SessionCrypto.newId()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(SessionCrypto.newId()).not.toBe(SessionCrypto.newId());
  });
});

describe("DSM error mapping", () => {
  it("maps auth codes", () => {
    expect(mapAuthError(400).code).toBe("INVALID_CREDENTIALS");
    expect(mapAuthError(403).code).toBe("OTP_REQUIRED");
    expect(mapAuthError(404).code).toBe("OTP_INVALID");
    expect(mapAuthError(406).code).toBe("OTP_ENFORCED");
    expect(mapAuthError(407).code).toBe("IP_BLOCKED");
    expect(mapAuthError(106).code).toBe("SESSION_EXPIRED");
  });
  it("maps File Station codes in their own context", () => {
    expect(mapFileStationError(400).code).toBe("INVALID_REQUEST");
    expect(mapFileStationError(105).code).toBe("FORBIDDEN");
    expect(mapFileStationError(407).code).toBe("FORBIDDEN");
    expect(mapFileStationError(408).code).toBe("NOT_FOUND");
    expect(mapFileStationError(119).code).toBe("SESSION_EXPIRED");
    expect(mapFileStationError(999).code).toBe("DSM_ERROR");
  });
});

describe("config", () => {
  it("lists issues instead of crashing when unconfigured", () => {
    const c = loadConfig({});
    expect(c.configIssues.length).toBeGreaterThanOrEqual(2);
    expect(c.COOKIE_SECURE).toBe(true);
  });
  it("rejects DSM_URL with embedded credentials", () => {
    const c = loadConfig({ DSM_URL: "https://admin:pw@nas:5001", SESSION_SECRET: "x".repeat(40) });
    expect(c.dsmUrl).toBeNull();
    expect(c.configIssues.join()).toContain("credentials");
  });
  it("parses TRUST_PROXY forms", () => {
    expect(loadConfig({ TRUST_PROXY: "true" }).trustProxy).toBe(true);
    expect(loadConfig({ TRUST_PROXY: "1" }).trustProxy).toBe(1);
    expect(loadConfig({ TRUST_PROXY: "172.16.0.0/12, 127.0.0.1" }).trustProxy).toEqual(["172.16.0.0/12", "127.0.0.1"]);
  });
});

describe("login throttle", () => {
  it("locks after the threshold and unlocks after the lock period", () => {
    let now = 0;
    const t = new LoginThrottle(3, 1000, 1000, () => now);
    t.fail("Bob");
    t.fail("bob");
    expect(t.retryAfter("bob")).toBe(0);
    t.fail("BOB ");
    expect(t.retryAfter("bob")).toBe(1000);
    now = 1001;
    expect(t.retryAfter("bob")).toBe(0);
  });
});

describe("Cloudflare Access gate", () => {
  it("requires a valid Access JWT and binds the identity to the session", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const jwks = createLocalJWKSet({ keys: [jwk] });
    const team = "team.cloudflareaccess.com";
    const aud = "aud-tag-123";
    const sign = (email: string, audience = aud) =>
      new SignJWT({ email })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(`https://${team}`)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);

    const h = await makeHarness({ CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: aud }, { cfJwks: jwks });
    try {
      const none = await h.app.inject({ method: "GET", url: "/api/auth/session" });
      expect(none.statusCode).toBe(403);
      expect(none.json().error.code).toBe("ACCESS_DENIED_EDGE");

      const wrongAud = await h.app.inject({ method: "GET", url: "/api/auth/session", headers: { "cf-access-jwt-assertion": await sign("a@x.com", "other") } });
      expect(wrongAud.statusCode).toBe(403);

      // Health check stays open for Docker.
      expect((await h.app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);

      const tokA = await sign("a@x.com");
      const res = await h.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { "x-csrf-token": "login", "cf-access-jwt-assertion": tokA },
        payload: { username: "alice", password: "alice-pw" },
      });
      expect(res.statusCode).toBe(200);
      const cookie = res.cookies.find((c) => c.name === "__Host-sfm_session")!.value;

      const same = await h.app.inject({ method: "GET", url: "/api/files/shares", cookies: { "__Host-sfm_session": cookie }, headers: { "cf-access-jwt-assertion": tokA } });
      expect(same.statusCode).toBe(200);

      // A valid Access identity is NOT a Synology login...
      const noDsm = await h.app.inject({ method: "GET", url: "/api/files/shares", headers: { "cf-access-jwt-assertion": tokA } });
      expect(noDsm.statusCode).toBe(401);

      // ...and a session cookie replayed under a different Access identity is revoked.
      const other = await h.app.inject({ method: "GET", url: "/api/files/shares", cookies: { "__Host-sfm_session": cookie }, headers: { "cf-access-jwt-assertion": await sign("b@x.com") } });
      expect(other.statusCode).toBe(401);
      const again = await h.app.inject({ method: "GET", url: "/api/files/shares", cookies: { "__Host-sfm_session": cookie }, headers: { "cf-access-jwt-assertion": tokA } });
      expect(again.statusCode).toBe(401);

      // Not even the sign-in page or static files without Access.
      expect((await h.app.inject({ method: "GET", url: "/login" })).statusCode).toBe(403);
      expect((await h.app.inject({ method: "GET", url: "/" })).statusCode).toBe(403);
      // Only the home-screen icons are reachable without Access (iOS fetches them cookie-less).
      for (const u of ["/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/favicon.svg"]) {
        expect((await h.app.inject({ method: "GET", url: u })).statusCode, u).not.toBe(403);
      }
      for (const u of ["/apple-touch-icon.png?x=1", "/manifest.webmanifest", "/icon.svg", "/api/files/shares"]) {
        expect((await h.app.inject({ method: "GET", url: u })).statusCode, u).toBe(403);
      }
    } finally {
      await h.close();
    }
  });

  it("enforces CF_ACCESS_ALLOWED_EMAILS as a second lock", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
    const team = "team.cloudflareaccess.com";
    const sign = (email: string) =>
      new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(`https://${team}`).setAudience("aud").setIssuedAt().setExpirationTime("5m").sign(privateKey);
    const h = await makeHarness({ CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: "aud", CF_ACCESS_ALLOWED_EMAILS: "Me@Example.com, partner@example.com" }, { cfJwks: jwks });
    try {
      const ok = await h.app.inject({ method: "GET", url: "/api/auth/session", headers: { "cf-access-jwt-assertion": await sign("me@example.com") } });
      expect(ok.statusCode).toBe(200);
      const stranger = await h.app.inject({ method: "GET", url: "/api/auth/session", headers: { "cf-access-jwt-assertion": await sign("someone@else.com") } });
      expect(stranger.statusCode).toBe(403);
      expect(stranger.json().error.code).toBe("ACCESS_DENIED_EDGE");
    } finally {
      await h.close();
    }
  });

  it("refuses to run in production without Cloudflare Access unless explicitly allowed", () => {
    const base = { NODE_ENV: "production", DSM_URL: "http://10.0.0.1:5000", SESSION_SECRET: "x".repeat(40) };
    expect(loadConfig(base).configIssues.join(" ")).toContain("Cloudflare Access validation is required");
    expect(loadConfig({ ...base, ALLOW_WITHOUT_CF_ACCESS: "true" }).configIssues).toEqual([]);
    expect(loadConfig({ ...base, CF_ACCESS_TEAM_DOMAIN: "t.cloudflareaccess.com", CF_ACCESS_AUD: "a" }).configIssues).toEqual([]);
    expect(loadConfig({ ...base, ALLOW_WITHOUT_CF_ACCESS: "true", CF_ACCESS_ALLOWED_EMAILS: "a@b.c" }).configIssues.join(" ")).toContain("CF_ACCESS_ALLOWED_EMAILS");
  });

  it("uses stricter privacy defaults", () => {
    const c = loadConfig({ NODE_ENV: "test" });
    expect(c.SESSION_IDLE_MINUTES).toBe(15);
    expect(c.SESSION_ABSOLUTE_HOURS).toBe(8);
    expect(c.AUDIT_RETENTION_DAYS).toBe(30);
    expect(c.MEDIA_BROWSER_CACHE).toBe(false);
  });
});

describe("system status and security headers", () => {
  it("reports discovered DSM APIs without leaking configuration", async () => {
    const h = await makeHarness();
    try {
      // Anonymous: only "configured" and "reachable", nothing else.
      const anon = await h.app.inject({ method: "GET", url: "/api/system/status" });
      expect(anon.json()).toEqual({ limited: true, configured: true, issues: [], dsm: { reachable: true } });
      const { cookie } = await login(h, "alice", "alice-pw");
      const res = await h.app.inject({ method: "GET", url: "/api/system/status", ...authed(cookie!) });
      const body = res.json();
      expect(body.configured).toBe(true);
      expect(body.version).toBeDefined();
      expect(body.dsm.reachable).toBe(true);
      expect(body.dsm.missingRequired).toEqual([]);
      expect(res.body).not.toContain(h.dsm.url);
      expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
      expect(res.headers["x-frame-options"]).toBeDefined();
      expect(res.headers["strict-transport-security"]).toBeDefined();
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["x-robots-tag"]).toContain("noindex");
      expect(res.headers["permissions-policy"]).toContain("geolocation=()");
    } finally {
      await h.close();
    }
  });

  it("explains when File Station APIs are missing", async () => {
    const h = await makeHarness();
    try {
      h.dsm.apiOverride = { "SYNO.API.Auth": { path: "entry.cgi", minVersion: 1, maxVersion: 6 } };
      const { cookie } = await login(h, "alice", "alice-pw");
      const res = await h.app.inject({ method: "GET", url: "/api/system/status", ...authed(cookie!) });
      expect(res.json().dsm.missingRequired).toContain("SYNO.FileStation.List");
      const list = await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(cookie!) });
      expect(list.statusCode).toBe(502);
      expect(list.json().error.code).toBe("DSM_API_UNAVAILABLE");
    } finally {
      await h.close();
    }
  });
});

describe("upload push gate", () => {
  it("saves up to four small files at once but only two large ones, in order", async () => {
    const gate = new WeightedGate(4);
    let running = 0;
    let peak = 0;
    const order: string[] = [];
    const job = (name: string, size: number) =>
      gate.run(pushWeight(size), async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        order.push(name);
        running--;
      });
    await Promise.all(["a", "b", "c", "d", "e", "f"].map((n) => job(n, 1024)));
    expect(peak).toBe(4);
    peak = 0;
    await Promise.all(["A", "B", "C"].map((n) => job(n, 500 * 1024 * 1024)));
    expect(peak).toBe(2);
    // A large file waiting isn't overtaken by small ones queued after it.
    order.length = 0;
    await Promise.all([job("s1", 1), job("s2", 1), job("s3", 1), job("L", 2 ** 30), job("s4", 1)]);
    expect(order.indexOf("L")).toBeLessThan(order.indexOf("s4"));
  });
});
