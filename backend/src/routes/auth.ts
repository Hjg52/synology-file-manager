import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { AppError } from "../errors.js";
import { clearSessionCookie, setSessionCookie, type Services } from "../app.js";
import { requireSession } from "./guard.js";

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

        // Replace any existing session in this browser.
        const existing = req.cookies[s.cookieName];
        if (existing) {
          const prev = await s.sessions.get(existing);
          if (prev.status === "ok") {
            await s.sessions.destroy(existing);
            void s.dsm.logout(prev.session.dsm);
          }
        }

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

        const session = await s.sessions.create({
          username: body.username,
          dsm: { sid: dsmSession.sid, synoToken: dsmSession.synoToken },
          edgeIdentity: req.edgeIdentity,
          // IP and browser are deliberately not kept with the session; the
          // audit log records the sign-in IP for AUDIT_RETENTION_DAYS only.
        });
        setSessionCookie(reply, s.cookieName, session.id, s.config.COOKIE_SECURE);
        s.audit.record({ event: "login", outcome: "success", username: body.username, ip: req.ip });
        return {
          authenticated: true,
          username: session.username,
          csrfToken: s.crypto.csrfToken(session.id),
          expiresAt: session.expiresAt,
          idleTimeoutMs: s.config.SESSION_IDLE_MINUTES * 60_000,
        };
      },
    );

    app.post("/logout", { preHandler: requireSession(s) }, async (req, reply) => {
      const session = req.appSession!;
      await s.sessions!.destroy(session.id);
      s.tasks.dropOwner(session.id);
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
      s.locks.lockAll(session.id);
      await s.uploads?.dropOwner(session.id);
      // Other sessions' staged uploads and task tracking are swept on schedule.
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
      const locks = await s.locks.forUser(session.username).catch(() => []);
      s.vaults?.stop(locks.map((l) => l.vaultId));
      const ended = await s.sessions!.destroyAllFor(session.username);
      s.tasks.dropOwner(session.id);
      await s.uploads?.dropOwner(session.id);
      for (const dsm of ended) if (dsm) void s.dsm!.logout(dsm, { force: true });
      clearSessionCookie(reply, s.cookieName, s.config.COOKIE_SECURE);
      reply.header("clear-site-data", '"cache", "cookies", "storage"');
      s.audit.record({ event: "logout", outcome: "success", username: session.username, ip: req.ip, detail: `panic (${ended.length})` });
      return { authenticated: false };
    });

    app.get("/session", async (req, reply) => {
      if (!s.sessions || !s.crypto) return { authenticated: false };
      const lookup = await s.sessions.get(req.cookies[s.cookieName]);
      if (lookup.status !== "ok") {
        if (lookup.status === "expired") {
          if (lookup.dsm && s.dsm) void s.dsm.logout(lookup.dsm);
          clearSessionCookie(reply, s.cookieName, s.config.COOKIE_SECURE);
        }
        return { authenticated: false, expired: lookup.status === "expired" };
      }
      const session = lookup.session;
      if (session.edgeIdentity && req.edgeIdentity !== session.edgeIdentity) return { authenticated: false };
      reply.header("cache-control", "no-store");
      return {
        authenticated: true,
        username: session.username,
        csrfToken: s.crypto.csrfToken(session.id),
        expiresAt: session.expiresAt,
        idleTimeoutMs: s.config.SESSION_IDLE_MINUTES * 60_000,
      };
    });
  };
