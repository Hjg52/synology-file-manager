import { createLocalJWKSet, errors as joseErrors, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from "jose";
import type { Logger } from "pino";
import { AppError } from "../errors.js";

/** Fetches the team's public signing keys (`/cdn-cgi/access/certs`). */
export type CertsFetcher = (url: string, signal: AbortSignal) => Promise<JSONWebKeySet>;

export interface CfKeyOptions {
  /** Background refresh interval (default 5 min). */
  refreshMs?: number;
  /** Give up on one fetch after this long (default 10 s). */
  timeoutMs?: number;
  /** Don't refetch for an unknown key id more often than this (default 30 s). */
  cooldownMs?: number;
  /**
   * Keep using the last good keys for at most this long when every refresh
   * fails (default 24 h). Cloudflare keeps a retired key published for 7 days
   * after rotating, so this never drops a key Cloudflare still uses, but a
   * NAS cut off from Cloudflare for a day stops trusting what it last saw.
   */
  maxStaleMs?: number;
  fetchCerts?: CertsFetcher;
  now?: () => number;
  logger?: Pick<Logger, "warn" | "info">;
}

/** The keys couldn't be fetched: a connection problem, not a bad token. */
export class EdgeKeysUnavailable extends Error {
  constructor(message: string, opts?: { cause?: unknown }) {
    super(message, opts);
    this.name = "EdgeKeysUnavailable";
  }
}

const defaultFetch: CertsFetcher = async (url, signal) => {
  const res = await fetch(url, { signal, redirect: "error", headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`certs endpoint answered ${res.status}`);
  return (await res.json()) as JSONWebKeySet;
};

/**
 * Cloudflare Access signing keys, kept fresh in the background (TD-036).
 *
 * jose's remote key set refetches lazily once its cache expires, on the
 * request path: if that one fetch fails or times out (a busy DS223 mid-upload)
 * every request waiting on it was rejected as "Invalid token". Here the keys
 * are refreshed ahead of time, a failed refresh keeps the last good keys, and
 * a request only fails when there are no usable keys at all, as a 503 the
 * browser retries.
 */
export class CfAccessKeys {
  private local: ReturnType<typeof createLocalJWKSet> | null = null;
  private fetchedAt = 0;
  private lastAttempt = 0;
  private inflight: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly refreshMs: number;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;
  private readonly maxStaleMs: number;
  private readonly fetchCerts: CertsFetcher;
  private readonly now: () => number;

  constructor(
    private readonly url: string,
    private readonly opts: CfKeyOptions = {},
  ) {
    this.refreshMs = opts.refreshMs ?? 5 * 60_000;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    this.maxStaleMs = opts.maxStaleMs ?? 24 * 3_600_000;
    this.fetchCerts = opts.fetchCerts ?? defaultFetch;
    this.now = opts.now ?? Date.now;
  }

  /** Fetch now and then every `refreshMs`, off the request path. */
  start(): void {
    if (this.timer) return;
    void this.refresh().catch(() => {});
    this.timer = setInterval(() => void this.refresh().catch(() => {}), this.refreshMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One fetch at a time; on failure the current keys stay in place. */
  refresh(): Promise<void> {
    this.inflight ??= (async () => {
      this.lastAttempt = this.now();
      try {
        const set = await this.fetchCerts(this.url, AbortSignal.timeout(this.timeoutMs));
        if (!set || !Array.isArray(set.keys) || set.keys.length === 0) throw new Error("certs endpoint returned no keys");
        this.local = createLocalJWKSet(set);
        this.fetchedAt = this.now();
      } catch (err) {
        this.opts.logger?.warn({ err: { name: (err as Error)?.name, message: (err as Error)?.message }, haveKeys: this.usable() }, "Cloudflare Access key refresh failed; keeping the last good keys");
        throw new EdgeKeysUnavailable("Couldn't fetch Cloudflare Access keys.", { cause: err });
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private usable(): boolean {
    return !!this.local && this.now() - this.fetchedAt <= this.maxStaleMs;
  }

  /** jose key resolver: last good keys, refetching only when there are none or the key id is new. */
  readonly getKey: JWTVerifyGetKey = async (header, token) => {
    if (!this.usable()) {
      await this.refresh().catch((err) => {
        if (!this.usable()) throw err;
      });
    }
    try {
      return await this.local!(header, token);
    } catch (err) {
      if (!(err instanceof joseErrors.JWKSNoMatchingKey)) throw err;
      // Possibly a key Cloudflare just rotated in. Refetch, but not on every bad token.
      if (this.now() - this.lastAttempt < this.cooldownMs) throw err;
      try {
        await this.refresh();
      } catch {
        // Can't tell a new key from a forged key id without the fresh set.
        throw new EdgeKeysUnavailable("Couldn't fetch Cloudflare Access keys to check a new key.", { cause: err });
      }
      return await this.local!(header, token);
    }
  };
}

/**
 * Validates Cloudflare Access application tokens (Cf-Access-Jwt-Assertion).
 *
 * This is an *edge* gate only: a valid Access token proves the request came
 * through Cloudflare Access, and nothing about Synology. Synology sign-in is
 * always required separately.
 */
export class CfAccessVerifier {
  private readonly jwks: JWTVerifyGetKey;
  private readonly keys: CfAccessKeys | null = null;
  private readonly issuer: string;

  constructor(
    teamDomain: string,
    private readonly audience: string,
    opts: { jwks?: JWTVerifyGetKey } & CfKeyOptions = {},
  ) {
    const host = teamDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    this.issuer = `https://${host}`;
    if (opts.jwks) {
      this.jwks = opts.jwks;
    } else {
      this.keys = new CfAccessKeys(`${this.issuer}/cdn-cgi/access/certs`, opts);
      this.jwks = this.keys.getKey;
    }
  }

  /** Begin background key refreshes (no-op with injected test keys). */
  start(): void {
    this.keys?.start();
  }

  stop(): void {
    this.keys?.stop();
  }

  /** Returns the Access identity (email or common name for service tokens). */
  async verify(token: string | undefined): Promise<string> {
    if (!token) throw new AppError("ACCESS_DENIED_EDGE", "Missing Cloudflare Access token.");
    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ["RS256"],
        clockTolerance: 30,
      });
      const id = (payload.email as string | undefined) ?? (payload.common_name as string | undefined) ?? payload.sub;
      if (!id) throw new Error("token has no subject");
      return id;
    } catch (err) {
      if (err instanceof EdgeKeysUnavailable) {
        throw new AppError("EDGE_UNAVAILABLE", "Connection problem: couldn't check your Cloudflare sign-in. Retrying usually fixes this.", { cause: err });
      }
      throw new AppError("ACCESS_DENIED_EDGE", "Invalid Cloudflare Access token.", { cause: err });
    }
  }
}
