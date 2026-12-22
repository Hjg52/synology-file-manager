import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import pino, { type Logger } from "pino";
import type { Dispatcher } from "undici";
import type { JWTVerifyGetKey } from "jose";
import { ZodError } from "zod";
import type { AppConfig } from "./config.js";
import { openDb, type Db } from "./db/client.js";
import { AppError } from "./errors.js";
import { Audit } from "./audit.js";
import { DsmClient, safeErr } from "./synology/client.js";
import { FileStation } from "./synology/filestation.js";
import { SessionCrypto } from "./sessions/crypto.js";
import { SessionStore, type AppSession } from "./sessions/store.js";
import { CfAccessVerifier } from "./security/cfAccess.js";
import { LoginThrottle } from "./security/throttle.js";
import { authRoutes } from "./routes/auth.js";
import { Passkeys } from "./passkeys/passkeys.js";
import { fileRoutes } from "./routes/files.js";
import { systemRoutes } from "./routes/system.js";
import { opsRoutes } from "./routes/ops.js";
import { lockRoutes } from "./routes/locks.js";
import { trashRoutes } from "./routes/trash.js";
import { storageRoutes } from "./routes/storage.js";
import { duplicateRoutes } from "./routes/duplicates.js";
import { TaskRegistry } from "./ops/tasks.js";
import { UploadManager } from "./ops/uploads.js";
import { DuplicateScans } from "./ops/duplicates.js";
import { FolderLocks, loadLockKey } from "./locks/locks.js";
import { Vaults } from "./vault/vault.js";

declare module "fastify" {
  interface FastifyRequest {
    edgeIdentity: string | null;
    appSession: AppSession | null;
  }
}

export interface AppDeps {
  config: AppConfig;
  logger?: Logger;
  db?: Db;
  /** Test hook: route DSM traffic through a custom dispatcher. */
  dsmDispatcher?: Dispatcher;
  /** Test hook: custom JWKS for Cloudflare Access. */
  cfJwks?: JWTVerifyGetKey;
  now?: () => number;
  /** Test hook: folder-lock key instead of the key file. */
  lockKey?: Buffer;
  /** Test hook: upload chunk size and DSM MD5 poll interval. */
  uploads?: { chunkSize?: number; verifyPollMs?: number };
  /** Test hook: duplicate check poll interval and file limit. */
  duplicates?: { pollMs?: number; maxFiles?: number };
}

export interface Services {
  config: AppConfig;
  dsm: DsmClient | null;
  files: FileStation | null;
  sessions: SessionStore | null;
  crypto: SessionCrypto | null;
  audit: Audit;
  throttle: LoginThrottle;
  cookieName: string;
  db: Db;
  tasks: TaskRegistry;
  uploads: UploadManager | null;
  duplicates: DuplicateScans | null;
  locks: FolderLocks;
  vaults: Vaults | null;
  /** Passkey sign-in; null unless PUBLIC_ORIGIN and SESSION_SECRET are set (TD-031). */
  passkeys: Passkeys | null;
}

export async function buildApp(deps: AppDeps): Promise<{ app: FastifyInstance; services: Services }> {
  const { config } = deps;
  const logger =
    deps.logger ??
    pino({
      level: config.LOG_LEVEL,
      redact: {
        paths: ["req.headers.cookie", "req.headers.authorization", 'req.headers["cf-access-jwt-assertion"]', "password", "*.password", "passwd", "otp", "*.otp", "sid", "_sid"],
        censor: "[redacted]",
      },
    });

  const app: FastifyInstance = Fastify({
    loggerInstance: logger as unknown as FastifyBaseLogger,
    // Fastify accepts a hop count at runtime; its typings omit number.
    trustProxy: config.trustProxy as boolean | string[],
    bodyLimit: 64 * 1024,
    requestIdHeader: false,
    // Fastify's built-in request log records the full URL (query string
    // included). We log our own line below with the route pattern only, so
    // no file or folder name can end up in the container logs.
    disableRequestLogging: true,
  });

  const db = deps.db ?? openDb(join(config.DATA_DIR, "app.db"));
  const audit = new Audit(db, logger.child({ module: "audit" }));
  const crypto = config.SESSION_SECRET && config.SESSION_SECRET.length >= 32 ? new SessionCrypto(config.SESSION_SECRET) : null;
  const sessions = crypto
    ? new SessionStore(db, crypto, { idleMs: config.SESSION_IDLE_MINUTES * 60_000, absoluteMs: config.SESSION_ABSOLUTE_HOURS * 3_600_000 }, deps.now)
    : null;
  const dsm = config.dsmUrl
    ? new DsmClient({
        baseUrl: config.dsmUrl,
        timeoutMs: config.DSM_REQUEST_TIMEOUT_MS,
        logger,
        caFile: config.DSM_CA_FILE,
        rejectUnauthorized: config.DSM_TLS_REJECT_UNAUTHORIZED,
        dispatcher: deps.dsmDispatcher,
      })
    : null;
  const files = dsm ? new FileStation(dsm) : null;
  const throttle = new LoginThrottle(config.ACCOUNT_LOCKOUT_THRESHOLD, config.ACCOUNT_LOCKOUT_MINUTES * 60_000, undefined, deps.now);
  const cookieName = config.COOKIE_SECURE ? "__Host-sfm_session" : "sfm_session";
  const cf =
    config.cfAccessEnabled && config.CF_ACCESS_TEAM_DOMAIN && config.CF_ACCESS_AUD
      ? new CfAccessVerifier(config.CF_ACCESS_TEAM_DOMAIN, config.CF_ACCESS_AUD, { jwks: deps.cfJwks, logger: logger.child({ module: "cf-access" }) })
      : null;

  const tasks = new TaskRegistry(deps.now);
  const uploads = files
    ? new UploadManager(files, logger, {
        dir: config.UPLOAD_STAGING_DIR ?? join(config.DATA_DIR, "uploads"),
        maxBytes: config.UPLOAD_MAX_BYTES,
        pushTimeoutMs: config.UPLOAD_PUSH_TIMEOUT_MINUTES * 60_000,
        verify: config.UPLOAD_VERIFY,
        ...deps.uploads,
        now: deps.now,
      })
    : null;
  if (uploads) await uploads.init();
  const duplicates = files ? new DuplicateScans(files, logger, deps.now, deps.duplicates) : null;

  const locks = new FolderLocks(db, deps.lockKey ?? loadLockKey(config.FOLDER_LOCK_KEY_FILE ?? join(config.DATA_DIR, "folder-locks.key")), deps.now);

  const vaults = files ? new Vaults(files, locks, logger, { pushTimeoutMs: config.UPLOAD_PUSH_TIMEOUT_MINUTES * 60_000, tmpDir: join(config.DATA_DIR, "vault-tmp"), hold: dsm ? (d) => dsm.hold(d) : undefined }) : null;

  const passkeys = crypto && config.publicOrigin && config.SESSION_SECRET ? new Passkeys(db, config.SESSION_SECRET, config.publicOrigin, deps.now) : null;

  const services: Services = { config, dsm, files, sessions, crypto, audit, throttle, cookieName, db, tasks, uploads, duplicates, locks, vaults, passkeys };

  app.decorateRequest("edgeIdentity", null);
  app.decorateRequest("appSession", null);

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        "default-src": ["'self'"],
        "base-uri": ["'self'"],
        "connect-src": ["'self'"],
        "img-src": ["'self'", "data:", "blob:"],
        "media-src": ["'self'", "blob:"],
        "style-src": ["'self'", "'unsafe-inline'"],
        "script-src": ["'self'"],
        "font-src": ["'self'", "data:"],
        "object-src": ["'none'"],
        "frame-ancestors": ["'none'"],
        "form-action": ["'self'"],
      },
    },
    strictTransportSecurity: config.COOKIE_SECURE ? { maxAge: 15552000, includeSubDomains: false } : false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: "no-referrer" },
  });
  app.addHook("onSend", async (_req, reply, payload) => {
    // Private app: ask any crawler that somehow gets here not to index it.
    reply.header("x-robots-tag", "noindex, nofollow, noarchive");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=(), browsing-topics=()");
    return payload;
  });
  app.addHook("onResponse", async (req, reply) => {
    // Route pattern (e.g. /api/files/download), never the raw URL.
    req.log.info({ method: req.method, route: req.routeOptions.url ?? "(unmatched)", status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, "request");
  });
  await app.register(rateLimit, { global: false });

  // --- Edge gate: Cloudflare Access (only when configured) -----------------
  // Home-screen icons are the only exception: iOS fetches the touch icon
  // without the Access cookie, so behind Access it falls back to a letter
  // icon. They are generic artwork and reveal nothing (TD-029).
  // Every request except the container's own health check must carry a valid
  // Access token, so nothing (not even the sign-in page) is served to anyone
  // who reaches the container without going through Cloudflare Access.
  app.addHook("onRequest", async (req) => {
    if (!cf || req.url === "/healthz" || PUBLIC_ICONS.has(req.url)) return;
    const token = (req.headers["cf-access-jwt-assertion"] as string | undefined) ?? req.cookies?.["CF_Authorization"];
    req.edgeIdentity = await cf.verify(token);
    if (config.cfAllowedEmails && !config.cfAllowedEmails.includes(req.edgeIdentity.toLowerCase())) {
      audit.record({ event: "edge_identity_mismatch", outcome: "failure", ip: req.ip, detail: "Access identity not in CF_ACCESS_ALLOWED_EMAILS" });
      throw new AppError("ACCESS_DENIED_EDGE", "This account isn't allowed to use this app.");
    }
  });

  // --- CSRF / cross-site request defence -----------------------------------
  // 1. SameSite=Strict cookie. 2. Mutating requests must carry a custom header
  // (forces a CORS preflight, which we never grant). 3. Origin, when present,
  // must match. 4. Authenticated mutations also need the session-bound token.
  app.addHook("onRequest", async (req) => {
    if (!req.url.startsWith("/api/") || ["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
    const origin = req.headers.origin;
    if (origin && origin !== expectedOrigin(req, config.publicOrigin)) {
      audit.record({ event: "csrf_rejected", outcome: "failure", ip: req.ip, detail: "origin mismatch" });
      throw new AppError("CSRF_FAILED", "Cross-site request blocked.");
    }
    if (!req.headers["x-csrf-token"]) {
      audit.record({ event: "csrf_rejected", outcome: "failure", ip: req.ip, detail: "missing token header" });
      throw new AppError("CSRF_FAILED", "Missing CSRF token.");
    }
  });

  // --- Errors ----------------------------------------------------------------
  app.setErrorHandler(async (err, req, reply) => {
    if (err instanceof AppError) {
      if (err.code === "SESSION_EXPIRED" && req.appSession && sessions) {
        await sessions.destroy(req.appSession.id);
        clearSessionCookie(reply, cookieName, config.COOKIE_SECURE);
        audit.record({ event: "session_expired", outcome: "failure", username: req.appSession.username, ip: req.ip, detail: `dsm code ${err.dsmCode ?? "n/a"}` });
      }
      if (err.code === "FORBIDDEN" && req.appSession) {
        audit.record({ event: "access_denied", outcome: "failure", username: req.appSession.username, ip: req.ip, detail: `${req.method} ${req.routeOptions.url ?? ""} dsm ${err.dsmCode ?? "n/a"}` });
      }
      if (err.status >= 500) req.log.warn({ err: safeErr(err) }, "request failed");
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: { code: "INVALID_REQUEST", message: err.issues.map((i) => i.message).join("; ") } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 429) {
      audit.record({ event: "rate_limited", outcome: "failure", ip: req.ip, detail: req.url.split("?")[0] });
      return reply.status(429).send({ error: { code: "TOO_MANY_ATTEMPTS", message: "Too many requests. Please wait a minute and try again." } });
    }
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
    }
    req.log.error({ err: safeErr(err) }, "unhandled error");
    return reply.status(500).send({ error: { code: "INTERNAL", message: "Something went wrong." } });
  });

  // --- Routes ------------------------------------------------------------------
  app.get("/healthz", async () => ({ status: "ok" }));
  await app.register(systemRoutes(services), { prefix: "/api/system" });
  await app.register(authRoutes(services), { prefix: "/api/auth" });
  await app.register(fileRoutes(services), { prefix: "/api/files" });
  await app.register(opsRoutes(services), { prefix: "/api/files" });
  await app.register(lockRoutes(services), { prefix: "/api/files/locks" });
  await app.register(trashRoutes(services), { prefix: "/api/files/trash" });
  await app.register(storageRoutes(services), { prefix: "/api/files/storage" });
  await app.register(duplicateRoutes(services), { prefix: "/api/files/duplicates" });

  // --- Static frontend (production) -----------------------------------------
  const staticDir = config.STATIC_DIR ? resolve(config.STATIC_DIR) : null;
  if (staticDir && existsSync(join(staticDir, "index.html"))) {
    // preCompressed: serve the .br/.gz copies made at build time when the browser accepts them.
    await app.register(fastifyStatic, {
      root: staticDir, wildcard: false, index: false, maxAge: "1h", preCompressed: true,
      // Build output has a content hash in its name, so it can never go stale:
      // no need to ask again on every start of the app. Only app code, and only
      // in the browser's own cache (private: not at Cloudflare).
      setHeaders: (reply, file) => void (/[\\/]assets[\\/]/.test(file) && reply.header("cache-control", "private, max-age=31536000, immutable")),
    });
    app.setNotFoundHandler((req, reply) => {
      if ((req.method === "GET" || req.method === "HEAD") && !req.url.startsWith("/api/")) {
        // cacheControl: false keeps our no-cache (the plugin would otherwise mark the page cacheable for an hour).
        return reply.header("cache-control", "no-cache").sendFile("index.html", { cacheControl: false });
      }
      return reply.status(404).send({ error: { code: "NOT_FOUND", message: "Not found." } });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: "NOT_FOUND", message: "Not found." } }));
  }

  // --- Housekeeping: expire sessions and log them out of DSM ----------------
  if (sessions && dsm) {
    const timer = setInterval(async () => {
      try {
        for (const s of await sessions.sweep()) {
          if (s.dsm) void dsm.logout(s.dsm);
          audit.record({ event: "session_expired", outcome: "success", username: s.username, detail: "swept" });
        }
        await audit.prune(config.AUDIT_RETENTION_DAYS);
        tasks.sweep();
        duplicates?.sweep();
        await passkeys?.pruneBrowsers();
        await uploads?.sweep();
      } catch (err) {
        logger.error({ err: safeErr(err) }, "session sweep failed");
      }
    }, 5 * 60_000);
    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
  }
  // Fetch Cloudflare Access keys ahead of time, off the request path (TD-036).
  cf?.start();
  app.addHook("onClose", async () => {
    cf?.stop();
    if (!deps.db) db.$client.close();
  });

  return { app, services };
}

function expectedOrigin(req: FastifyRequest, configured: string | null): string {
  if (configured) return configured;
  return `${req.protocol}://${req.host}`;
}

export function setSessionCookie(reply: FastifyReply, name: string, value: string, secure: boolean): void {
  // A browser-session cookie (no Max-Age): it goes when the browser closes.
  // The server still enforces the idle and absolute limits on its own.
  reply.setCookie(name, value, { httpOnly: true, secure, sameSite: "strict", path: "/" });
}

/** Marks a browser that may use passkey sign-in (TD-032). Holds no access by itself. */
export const deviceCookieName = (secure: boolean) => (secure ? "__Host-sfm_device" : "sfm_device");

export function setDeviceCookie(reply: FastifyReply, value: string, secure: boolean, days: number): void {
  reply.setCookie(deviceCookieName(secure), value, { httpOnly: true, secure, sameSite: "strict", path: "/", maxAge: days * 86_400 });
}

const PUBLIC_ICONS = new Set(["/apple-touch-icon.png", "/apple-touch-icon-precomposed.png", "/icon-192.png", "/icon-512.png", "/favicon.svg"]);

export function clearSessionCookie(reply: FastifyReply, name: string, secure: boolean): void {
  reply.clearCookie(name, { httpOnly: true, secure, sameSite: "strict", path: "/" });
  // Drop cached thumbnails/media from this browser when a session ends.
  reply.header("clear-site-data", '"cache"');
}
