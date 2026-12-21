import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { DsmSession } from "../synology/client.js";
import { SessionCrypto } from "../sessions/crypto.js";
import { z } from "zod";
import { AppError } from "../errors.js";
import { clearSessionCookie, deviceCookieName, setDeviceCookie, setSessionCookie, type Services } from "../app.js";
import { BROWSER_TRUST_DAYS, DEVICE_KEY_TRUST_DAYS } from "../passkeys/passkeys.js";
import { requireSession } from "./guard.js";
import { VERSION } from "./system.js";

const LoginBody = z.object({
  // DSM accepts local users ("alice"), domain users ("DOMAIN\\alice") and UPNs.
  username: z.string().trim().min(1, "Username is required.").max(256),
  password: z.string().min(1, "Password is required.").max(1024),
  otp: z
    .string()
    .trim()
    .regex(/^\d{6,8}$/, "Verification code must be 6-8 digits.")
    .optional(),
});

/**
 * Coarse device label for the "Signed-in devices" list, e.g. "iPhone · Safari".
 * Only this is kept, never the full user agent or the IP (TD-034).
 */
export function deviceLabel(ua: string | undefined, how?: string): string {
  const u = ua ?? "";
  const os = /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Macintosh|Mac OS X/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows PC" : /Linux/.test(u) ? "Linux" : "Unknown device";
  const br = /Edg\//.test(u) ? "Edge" : /Firefox\/|FxiOS/.test(u) ? "Firefox" : /Chrome\/|CriOS/.test(u) ? "Chrome" : /Safari\//.test(u) ? "Safari" : /AppleWebKit/.test(u) ? "app" : "browser";
  return `${os} · ${br}${how ? ` · ${how}` : ""}`;
}

const SessionCryptoHash = (id: string) => SessionCrypto.hashId(id);

const PasskeyAssertion = z.object({
  // Shape is checked by the WebAuthn verifier; only size is limited here.
  response: z.object({ id: z.string().min(1).max(1024), rawId: z.string().max(1024), type: z.literal("public-key"), response: z.record(z.string(), z.unknown()) }).passthrough(),
  /** PRF output (base64url), from the authenticator via the browser. */
  prf: z.string().regex(/^[A-Za-z0-9_-]{43,88}$/).optional(),
  /** What the browser reported about PRF (no secrets), shown if set-up fails. */
  diag: z.string().regex(/^[\w ,:=.()/-]{0,200}$/).optional(),
  /** "device": `prf` is from this browser's own key, not the passkey (TD-033). */
  keySource: z.enum(["prf", "device"]).default("prf"),
  /** PIN for browser-key passkeys (TD-033); never stored. */
  pin: z.string().regex(/^\d{4,6}$/, "The PIN must be 4-6 digits.").optional(),
});

const PasskeyStart = z.object({
  password: z.string().min(1, "Password is required.").max(1024),
  otp: z
    .string()
    .trim()
    .regex(/^\d{6,8}$/, "Verification code must be 6-8 digits.")
    .optional(),
  name: z.string().trim().min(1).max(40).default("Passkey"),
});

export const authRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.post(
      "/login",
      { config: { rateLimit: { max: s.config.LOGIN_RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute" } } },
      async (req, reply) => {
        if (!s.dsm || !s.sessions || !s.crypto || s.config.configIssues.length > 0) {
          throw new AppError("NOT_CONFIGURED", "The app is not configured yet. An administrator needs to finish setup.");
        }
        const body = LoginBody.parse(req.body);
        const wait = s.throttle.retryAfter(body.username);
        if (wait > 0) {
          reply.header("retry-after", Math.ceil(wait / 1000));
          s.audit.record({ event: "login", outcome: "failure", username: body.username, ip: req.ip, detail: "throttled" });
          throw new AppError("TOO_MANY_ATTEMPTS", `Too many failed attempts. Try again in ${Math.ceil(wait / 60000)} minute(s).`);
        }

        await replaceExisting(req);

        let dsmSession;
        try {
          dsmSession = await s.dsm.login({ account: body.username, password: body.password, otpCode: body.otp });
        } catch (err) {
          if (err instanceof AppError) {
            // An OTP prompt is a normal step, not a failed attempt.
            if (err.code !== "OTP_REQUIRED") s.throttle.fail(body.username);
            s.audit.record({ event: "login", outcome: "failure", username: body.username, ip: req.ip, detail: `${err.code}${err.dsmCode ? ` (dsm ${err.dsmCode})` : ""}` });
          }
          throw err;
        }
        s.throttle.succeed(body.username);

        // DSM accepted the password (and code, if the account has 2-step):
        // this browser may now use passkeys (TD-032).
        if (s.passkeys) {
          const token = await s.passkeys.trustBrowser(body.username, req.cookies[deviceCookieName(s.config.COOKIE_SECURE)]);
          setDeviceCookie(reply, token, s.config.COOKIE_SECURE, BROWSER_TRUST_DAYS);
        }
        return openSession(req, reply, body.username, dsmSession, undefined);
      },
    );

    // --- Passkeys (TD-031) ------------------------------------------------------

    const passkeysOn = () => {
      if (!s.passkeys || !s.dsm || !s.sessions || !s.crypto || s.config.configIssues.length > 0) {
        throw new AppError("NOT_CONFIGURED", "Passkeys need PUBLIC_ORIGIN to be set.");
      }
      return s.passkeys;
    };

    app.post(
      "/passkey/options",
      { config: { rateLimit: { max: s.config.LOGIN_RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute" } } },
      async (_req, reply) => {
        const pk = passkeysOn();
        reply.header("cache-control", "no-store");
        return { options: await pk.loginOptions(), prfSalt: pk.prfSalt };
      },
    );

    app.post(
      "/passkey/login",
      { config: { rateLimit: { max: s.config.LOGIN_RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const pk = passkeysOn();
        const body = PasskeyAssertion.parse(req.body);
        let found;
        try {
          found = await pk.verifyLogin(body.response as never, body.prf, body.pin);
        } catch (err) {
          s.audit.record({ event: "login", outcome: "failure", ip: req.ip, detail: "passkey not accepted" });
          throw err;
        }
        const { username, secret } = found;
        const wait = s.throttle.retryAfter(username);
        if (wait > 0) {
          reply.header("retry-after", Math.ceil(wait / 1000));
          s.audit.record({ event: "login", outcome: "failure", username, ip: req.ip, detail: "passkey, throttled" });
          throw new AppError("TOO_MANY_ATTEMPTS", `Too many failed attempts. Try again in ${Math.ceil(wait / 60000)} minute(s).`);
        }
        const maxDays = found.keySource === "device" ? DEVICE_KEY_TRUST_DAYS : BROWSER_TRUST_DAYS;
        if (!(await pk.browserTrusted(req.cookies[deviceCookieName(s.config.COOKIE_SECURE)], username, maxDays))) {
          secret.password = "";
          s.audit.record({ event: "login", outcome: "failure", username, ip: req.ip, detail: "passkey: browser needs password sign-in" });
          throw new AppError(
            "FORBIDDEN",
            `Sign in with your password and verification code on this device first. This is needed once per device after the panic button, on a device that hasn't signed in with a password yet, or after ${maxDays} days without use.`,
          );
        }
        await replaceExisting(req);
        let dsmSession;
        try {
          dsmSession = await s.dsm!.login({ account: username, password: secret.password, device: secret.deviceId ? { id: secret.deviceId, name: secret.deviceName } : undefined });
        } catch (err) {
          if (err instanceof AppError) {
            s.audit.record({ event: "login", outcome: "failure", username, ip: req.ip, detail: `passkey: ${err.code}${err.dsmCode ? ` (dsm ${err.dsmCode})` : ""}` });
            if (err.code === "INVALID_CREDENTIALS") {
              // The NAS password changed: this passkey's copy is stale for good.
              await pk.drop(found.id);
              throw new AppError("INVALID_CREDENTIALS", "Your NAS password has changed since this passkey was set up, so it has been removed. Sign in with your password, then set up a passkey again.");
            }
            if (err.code === "OTP_REQUIRED") {
              throw new AppError("OTP_REQUIRED", "The NAS no longer trusts this passkey for 2-step verification (it may have been removed in DSM). Sign in with your password and code, then set up the passkey again.");
            }
          }
          throw err;
        } finally {
          secret.password = "";
        }
        s.throttle.succeed(username);
        return openSession(req, reply, username, dsmSession, "passkey");
      },
    );

    app.get("/passkeys", { preHandler: requireSession(s) }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (!s.passkeys) return { available: false, items: [] };
      return { available: true, items: await s.passkeys.list(req.appSession!.username) };
    });

    app.post(
      "/passkeys/start",
      { preHandler: requireSession(s), config: { rateLimit: { max: s.config.LOGIN_RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const pk = passkeysOn();
        const session = req.appSession!;
        const body = PasskeyStart.parse(req.body);
        const wait = s.throttle.retryAfter(session.username);
        if (wait > 0) {
          reply.header("retry-after", Math.ceil(wait / 1000));
          throw new AppError("TOO_MANY_ATTEMPTS", `Too many failed attempts. Try again in ${Math.ceil(wait / 60000)} minute(s).`);
        }
        // DSM checks the password (and code) and, for 2-step accounts, issues
        // a trusted-device token for this passkey. This extra DSM session is
        // only a check and is closed straight away.
        const deviceName = `Files app passkey (${body.name})`.slice(0, 60);
        let check;
        try {
          check = await s.dsm!.login({ account: session.username, password: body.password, otpCode: body.otp, device: { request: true } });
        } catch (err) {
          if (err instanceof AppError) {
            if (err.code !== "OTP_REQUIRED") s.throttle.fail(session.username);
            s.audit.record({ event: "passkey_added", outcome: "failure", username: session.username, ip: req.ip, detail: err.code });
          }
          throw err;
        }
        void s.dsm!.logout(check);
        s.throttle.succeed(session.username);
        const options = await pk.startEnrolment(
          SessionCryptoHash(session.id),
          session.username,
          { password: body.password, deviceId: check.deviceId, deviceName: check.deviceId ? deviceName : undefined },
          body.name,
        );
        reply.header("cache-control", "no-store");
        return { options, prfSalt: pk.prfSalt };
      },
    );

    app.post("/passkeys/finish", { preHandler: requireSession(s) }, async (req, reply) => {
      const pk = passkeysOn();
      const session = req.appSession!;
      const body = PasskeyAssertion.parse(req.body);
      const key = SessionCryptoHash(session.id);
      try {
        const out = await pk.finishRegistration(key, body.response as never, body.prf, body.keySource, body.pin);
        if (out.done) s.audit.record({ event: "passkey_added", outcome: "success", username: session.username, ip: req.ip });
        reply.header("cache-control", "no-store");
        return out.done ? { done: true } : { done: false, options: out.options, prfSalt: pk.prfSalt };
      } catch (err) {
        pk.cancelEnrolment(key);
        throw err;
      }
    });

    app.post("/passkeys/prf", { preHandler: requireSession(s) }, async (req) => {
      const pk = passkeysOn();
      const session = req.appSession!;
      const body = PasskeyAssertion.parse(req.body);
      const key = SessionCryptoHash(session.id);
      try {
        await pk.finishPrf(key, body.response as never, body.prf, body.diag, body.keySource, body.pin);
      } catch (err) {
        pk.cancelEnrolment(key);
        throw err;
      }
      s.audit.record({ event: "passkey_added", outcome: "success", username: session.username, ip: req.ip });
      return { done: true };
    });

    app.post("/passkeys/:id/remove", { preHandler: requireSession(s) }, async (req) => {
      const pk = passkeysOn();
      const session = req.appSession!;
      const { id } = z.object({ id: z.string().min(1).max(1024) }).parse(req.params);
      if (!(await pk.remove(session.username, id))) throw new AppError("NOT_FOUND", "Passkey not found.");
      s.audit.record({ event: "passkey_removed", outcome: "success", username: session.username, ip: req.ip });
      return { removed: true };
    });

    // --- Signed-in devices (TD-034) ------------------------------------------------

    app.get("/sessions", { preHandler: requireSession(s) }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      return { items: await s.sessions!.listFor(req.appSession!.username, req.appSession!.id) };
    });

    app.post("/sessions/:ref/end", { preHandler: requireSession(s) }, async (req) => {
      const session = req.appSession!;
      const { ref } = z.object({ ref: z.string().regex(/^[0-9a-f]{64}$/) }).parse(req.params);
      if (ref === SessionCryptoHash(session.id)) throw new AppError("INVALID_REQUEST", "Use Sign out to end this device's session.");
      const out = await s.sessions!.destroyByRef(session.username, ref);
      if (!out.found) throw new AppError("NOT_FOUND", "That device is already signed out.");
      s.locks.lockAllByHash(ref);
      if (out.dsm) void s.dsm!.logout(out.dsm);
      s.audit.record({ event: "logout", outcome: "success", username: session.username, ip: req.ip, detail: "one other device" });
      return { ended: true };
    });

    // --- shared helpers -----------------------------------------------------------

    // Replace any existing session in this browser.
    async function replaceExisting(req: FastifyRequest): Promise<void> {
      const existing = req.cookies[s.cookieName];
      if (!existing) return;
      const prev = await s.sessions!.get(existing);
      if (prev.status === "ok") {
        await s.sessions!.destroy(existing);
        void s.dsm!.logout(prev.session.dsm);
      }
    }

    async function openSession(req: FastifyRequest, reply: FastifyReply, username: string, dsmSession: DsmSession, how: string | undefined) {
      const session = await s.sessions!.create({
        username,
        dsm: { sid: dsmSession.sid, synoToken: dsmSession.synoToken },
        edgeIdentity: req.edgeIdentity,
        // Only a coarse device label is kept (for "Signed-in devices"); the
        // IP is not, and the audit log keeps the sign-in IP for
        // AUDIT_RETENTION_DAYS only.
        userAgent: deviceLabel(req.headers["user-agent"], how === "passkey" ? "passkey" : "password"),
      });
      setSessionCookie(reply, s.cookieName, session.id, s.config.COOKIE_SECURE);
      s.audit.record({ event: "login", outcome: "success", username, ip: req.ip, ...(how ? { detail: how } : {}) });
      return {
        authenticated: true,
        username: session.username,
        csrfToken: s.crypto!.csrfToken(session.id),
        expiresAt: session.expiresAt,
        idleTimeoutMs: s.config.SESSION_IDLE_MINUTES * 60_000,
      };
    }

    app.post("/logout", { preHandler: requireSession(s) }, async (req, reply) => {
      const session = req.appSession!;
      await s.sessions!.destroy(session.id);
      s.tasks.dropOwner(session.id);
      s.duplicates?.dropOwner(session.id);
      s.locks.lockAll(session.id);
      await s.uploads?.dropOwner(session.id);
      await s.dsm!.logout(session.dsm);
      clearSessionCookie(reply, s.cookieName, s.config.COOKIE_SECURE);
      s.audit.record({ event: "logout", outcome: "success", username: session.username, ip: req.ip });
      return { authenticated: false };
    });

    // Ends every session of this account (other browsers and devices too).
    app.post("/logout-all", { preHandler: requireSession(s) }, async (req, reply) => {
      const session = req.appSession!;
      // Also stops this account's encryption jobs (they would otherwise keep going after sign-out).
      const locks = await s.locks.forUser(session.username).catch(() => []);
      s.vaults?.stop(locks.map((l) => l.vaultId));
      const ended = await s.sessions!.destroyAllFor(session.username);
      s.tasks.dropOwner(session.id);
      s.duplicates?.dropUser(session.username);
      s.locks.lockAll(session.id);
      // Unfinished uploads of every session of this account (they could otherwise be resumed).
      await s.uploads?.dropUser(session.username);
      // Other sessions' task tracking is swept on schedule.
      for (const dsm of ended) if (dsm) void s.dsm!.logout(dsm, { force: true });
      clearSessionCookie(reply, s.cookieName, s.config.COOKIE_SECURE);
      s.audit.record({ event: "logout", outcome: "success", username: session.username, ip: req.ip, detail: `all sessions (${ended.length})` });
      return { authenticated: false, ended: ended.length };
    });

    // Panic button: lock every folder in every session of this account, stop
    // encryption jobs, end all sessions (DSM too) and tell the browser to drop
    // everything it holds for this site, Cloudflare Access cookie included.
    app.post("/panic", { preHandler: requireSession(s) }, async (req, reply) => {
      const session = req.appSession!;
      s.locks.lockUser(session.username);
      s.locks.lockAll(session.id);
      // Every device must sign in with password (+ code) again before a passkey works (TD-032).
      await s.passkeys?.forgetBrowsers(session.username);
      const locks = await s.locks.forUser(session.username).catch(() => []);
      s.vaults?.stop(locks.map((l) => l.vaultId));
      const ended = await s.sessions!.destroyAllFor(session.username);
      s.tasks.dropOwner(session.id);
      s.duplicates?.dropUser(session.username);
      await s.uploads?.dropUser(session.username);
      for (const dsm of ended) if (dsm) void s.dsm!.logout(dsm, { force: true });
      clearSessionCookie(reply, s.cookieName, s.config.COOKIE_SECURE);
      reply.header("clear-site-data", '"cache", "cookies", "storage"');
      s.audit.record({ event: "logout", outcome: "success", username: session.username, ip: req.ip, detail: `panic (${ended.length})` });
      return { authenticated: false };
    });

    app.get("/session", async (req, reply) => {
      if (!s.sessions || !s.crypto) return { authenticated: false, passkeys: false, version: VERSION };
      const lookup = await s.sessions.get(req.cookies[s.cookieName]);
      if (lookup.status !== "ok") {
        if (lookup.status === "expired") {
          if (lookup.dsm && s.dsm) void s.dsm.logout(lookup.dsm);
          clearSessionCookie(reply, s.cookieName, s.config.COOKIE_SECURE);
        }
        return { authenticated: false, expired: lookup.status === "expired", passkeys: Boolean(s.passkeys), version: VERSION };
      }
      const session = lookup.session;
      if (session.edgeIdentity && req.edgeIdentity !== session.edgeIdentity) return { authenticated: false, passkeys: Boolean(s.passkeys), version: VERSION };
      reply.header("cache-control", "no-store");
      return {
        authenticated: true,
        username: session.username,
        csrfToken: s.crypto.csrfToken(session.id),
        expiresAt: session.expiresAt,
        idleTimeoutMs: s.config.SESSION_IDLE_MINUTES * 60_000,
        passkeys: Boolean(s.passkeys), version: VERSION,
      };
    });
  };
