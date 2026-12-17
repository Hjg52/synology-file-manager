import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { Agent, request, type Dispatcher } from "undici";
import type { Logger } from "pino";
import { AppError } from "../errors.js";
import { mapAuthError, mapFileStationError, nestedCode } from "./errors.js";

/**
 * Thin client for the official Synology DSM Web API.
 *
 * Design rules (see docs/ARCHITECTURE.md):
 *  - API paths and versions are discovered at runtime via SYNO.API.Info.
 *  - Every file operation runs with the *end user's own* DSM session id.
 *    There is no shared/admin session anywhere in this client.
 *  - Credentials and session ids travel in POST bodies, never in URLs, so they
 *    don't land in proxy or DSM access logs.
 *  - Errors are mapped per API family into AppError; raw DSM codes are kept
 *    for logs only.
 */

export interface DsmApiEntry {
  path: string;
  minVersion: number;
  maxVersion: number;
}
export type DsmApiMap = Record<string, DsmApiEntry>;

export interface DsmSession {
  sid: string;
  synoToken?: string;
}

/** Version range this code is written against, per API. Highest overlap wins. */
export const SUPPORTED_VERSIONS: Record<string, [number, number]> = {
  "SYNO.API.Auth": [3, 6],
  "SYNO.FileStation.Info": [1, 2],
  "SYNO.FileStation.List": [1, 2],
  "SYNO.FileStation.Download": [1, 2],
  "SYNO.FileStation.Thumb": [1, 2],
  "SYNO.FileStation.CreateFolder": [1, 2],
  "SYNO.FileStation.Rename": [1, 2],
  "SYNO.FileStation.CopyMove": [1, 3],
  "SYNO.FileStation.Delete": [1, 2],
  "SYNO.FileStation.Search": [1, 2],
  "SYNO.FileStation.DirSize": [1, 2],
  "SYNO.FileStation.MD5": [1, 2],
  "SYNO.FileStation.Upload": [2, 2], // v2: plain multipart fields, overwrite=true|false (v3 changed the values)
};

/** APIs we look up during discovery (some are for later phases; shown in diagnostics). */
export const DISCOVERED_APIS = [
  "SYNO.API.Auth",
  "SYNO.FileStation.Info",
  "SYNO.FileStation.List",
  "SYNO.FileStation.Download",
  "SYNO.FileStation.Upload",
  "SYNO.FileStation.CreateFolder",
  "SYNO.FileStation.Rename",
  "SYNO.FileStation.CopyMove",
  "SYNO.FileStation.Delete",
  "SYNO.FileStation.Search",
  "SYNO.FileStation.DirSize",
  "SYNO.FileStation.Sharing",
  "SYNO.FileStation.Thumb",
  "SYNO.FileStation.MD5",
];

type Family = "auth" | "filestation";
type Params = Record<string, string | number | boolean | undefined>;

interface DsmEnvelope<T> {
  success: boolean;
  data?: T;
  error?: { code: number; errors?: unknown };
}

export interface DsmClientOptions {
  baseUrl: URL;
  timeoutMs: number;
  logger: Logger;
  caFile?: string;
  rejectUnauthorized?: boolean;
  /** Injected for tests. */
  dispatcher?: Dispatcher;
  discoveryTtlMs?: number;
}

export interface DsmStreamResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable;
}

const DSM_SESSION_NAME = "FileStation";

export class DsmClient {
  private readonly baseUrl: URL;
  private readonly dispatcher: Dispatcher;
  private readonly timeoutMs: number;
  private readonly log: Logger;
  private readonly discoveryTtlMs: number;
  private apiCache: { at: number; map: DsmApiMap } | null = null;
  private inflightDiscovery: Promise<DsmApiMap> | null = null;
  /**
   * DSM sessions a background job (folder encryption) is still using. A normal
   * sign-out or timeout of such a session is put off until the job ends, so
   * the job can finish after the browser is gone (TD-030).
   */
  private readonly held = new Map<string, { count: number; ended: boolean; forced: boolean; session: DsmSession }>();

  constructor(opts: DsmClientOptions) {
    this.baseUrl = opts.baseUrl;
    this.timeoutMs = opts.timeoutMs;
    this.log = opts.logger.child({ module: "dsm" });
    this.discoveryTtlMs = opts.discoveryTtlMs ?? 10 * 60_000;
    this.dispatcher =
      opts.dispatcher ??
      new Agent({
        connect: {
          ca: opts.caFile ? readFileSync(opts.caFile) : undefined,
          rejectUnauthorized: opts.rejectUnauthorized ?? true,
        },
        keepAliveTimeout: 10_000,
        connections: 16,
      });
  }

  private url(path: string): string {
    // DSM web APIs live under /webapi/. Discovery returns paths relative to it.
    return new URL(`/webapi/${path.replace(/^\/+/, "")}`, this.baseUrl).toString();
  }

  /** Discover API paths/versions via SYNO.API.Info. Cached; safe metadata only. */
  async discover(force = false): Promise<DsmApiMap> {
    if (!force && this.apiCache && Date.now() - this.apiCache.at < this.discoveryTtlMs) {
      return this.apiCache.map;
    }
    if (this.inflightDiscovery) return this.inflightDiscovery;
    this.inflightDiscovery = (async () => {
      const body = new URLSearchParams({
        api: "SYNO.API.Info",
        version: "1",
        method: "query",
        query: DISCOVERED_APIS.join(","),
      });
      const env = await this.post<DsmApiMap>(this.url("query.cgi"), body);
      if (!env.success || !env.data) {
        throw new AppError("DSM_ERROR", "DSM API discovery failed.", { dsmCode: env.error?.code });
      }
      this.apiCache = { at: Date.now(), map: env.data };
      return env.data;
    })();
    try {
      return await this.inflightDiscovery;
    } finally {
      this.inflightDiscovery = null;
    }
  }

  /** Pick path + version for an API, intersecting DSM's range with ours. */
  async resolve(api: string): Promise<{ path: string; version: number }> {
    const map = await this.discover();
    const entry = map[api];
    const supported = SUPPORTED_VERSIONS[api];
    if (!entry || !supported) {
      throw new AppError("DSM_API_UNAVAILABLE", `The NAS does not expose ${api}. Is File Station installed and enabled?`);
    }
    const version = Math.min(entry.maxVersion, supported[1]);
    if (version < Math.max(entry.minVersion, supported[0])) {
      throw new AppError("DSM_API_UNAVAILABLE", `The NAS's ${api} versions (${entry.minVersion}-${entry.maxVersion}) are not supported by this app.`);
    }
    return { path: entry.path, version };
  }

  async login(input: {
    account: string;
    password: string;
    otpCode?: string;
    /**
     * DSM "trusted device" token (2-step verification). `request` asks DSM for
     * one (sent with a valid OTP); `id` + `name` present one so DSM skips the
     * OTP. DSM issues, checks and can revoke these; the app never decides.
     */
    device?: { request?: boolean; id?: string; name?: string };
  }): Promise<DsmSession & { deviceId?: string }> {
    const { path, version } = await this.resolve("SYNO.API.Auth");
    const params: Params = {
      api: "SYNO.API.Auth",
      version,
      method: "login",
      account: input.account,
      passwd: input.password,
      session: DSM_SESSION_NAME,
      format: "sid",
      otp_code: input.otpCode,
    };
    if (input.device?.request) params.enable_device_token = "yes";
    if (input.device?.id) {
      params.device_id = input.device.id;
      params.device_name = input.device.name ?? "Files app";
    }
    // We deliberately do NOT request a SynoToken (enable_syno_token). On the
    // live DS223, every follow-up call failed with 119 while a token was issued
    // and sent in the POST body (suspected: DSM only reads it from the
    // X-SYNO-TOKEN header or query string). SynoToken is
    // DSM's CSRF defence for browser cookie sessions; this server-to-server
    // client uses format=sid and never exposes the sid to a browser.
    const env = await this.post<{ sid?: string; synotoken?: string; did?: string; device_id?: string }>(this.url(path), toForm(params));
    if (!env.success || !env.data?.sid) {
      const code = env.error?.code ?? 100;
      throw mapAuthError(code);
    }
    // The API guide calls it `did`; DSM 7 has been seen returning `device_id`.
    return { sid: env.data.sid, synoToken: env.data.synotoken, deviceId: env.data.did ?? env.data.device_id };
  }

  /** Best-effort logout; failures are logged, never thrown. */
  /** Keep this DSM session signed in until the returned release() runs. */
  hold(session: DsmSession): () => void {
    const h = this.held.get(session.sid) ?? { count: 0, ended: false, forced: false, session };
    h.count++;
    this.held.set(session.sid, h);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--h.count > 0) return;
      this.held.delete(session.sid);
      if (h.ended && !h.forced) void this.logout(session);
    };
  }

  /**
   * Ends the DSM session. If a background job still holds it, a normal logout
   * waits for the job to end; `force` (panic, sign out everywhere) never waits.
   */
  async logout(session: DsmSession, opts: { force?: boolean } = {}): Promise<void> {
    const h = this.held.get(session.sid);
    if (h) {
      if (!opts.force) {
        h.ended = true;
        this.log.info("DSM sign-out put off until a running encryption job finishes");
        return;
      }
      h.forced = true;
    }
    try {
      const { path, version } = await this.resolve("SYNO.API.Auth");
      const env = await this.post(this.url(path), toForm({ api: "SYNO.API.Auth", version, method: "logout", session: DSM_SESSION_NAME, ...sessionParams(session) }), sessionHeaders(session));
      if (!env.success) this.log.debug({ dsmCode: env.error?.code }, "DSM logout returned an error");
    } catch (err) {
      this.log.warn({ err: safeErr(err) }, "DSM logout failed");
    }
  }

  /** Call a JSON-returning DSM API with the user's session. */
  async call<T>(api: string, method: string, params: Params, session: DsmSession): Promise<T> {
    const { path, version } = await this.resolve(api);
    const family: Family = api.startsWith("SYNO.API.Auth") ? "auth" : "filestation";
    const env = await this.post<T>(this.url(path), toForm({ api, version, method, ...params, ...sessionParams(session) }), sessionHeaders(session));
    if (!env.success) {
      const code = env.error?.code ?? 100;
      throw family === "auth" ? mapAuthError(code) : mapFileStationError(code, nestedCode(env.error?.errors));
    }
    return env.data as T;
  }

  /**
   * SYNO.FileStation.Upload: multipart/form-data with the file part last.
   * The body is streamed from `file.open()` with an exact Content-Length, so
   * nothing is buffered in memory. `open` may be called twice (see below).
   */
  async upload(
    fields: Record<string, string | undefined>,
    file: { name: string; size: number; open: () => Readable },
    session: DsmSession,
    timeoutMs: number,
  ): Promise<unknown> {
    const { path, version } = await this.resolve("SYNO.FileStation.Upload");
    const attempt = async (sidInQuery: boolean) => {
      const boundary = "----sfm" + randomBytes(16).toString("hex");
      const parts: Record<string, string> = { api: "SYNO.FileStation.Upload", version: String(version), method: "upload" };
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) parts[k] = v;
      if (!sidInQuery) parts._sid = session.sid;
      let head = "";
      for (const [k, v] of Object.entries(parts)) {
        head += `--${boundary}\r\ncontent-disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
      }
      head += `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${multipartName(file.name)}"\r\ncontent-type: application/octet-stream\r\n\r\n`;
      const pre = Buffer.from(head, "utf8");
      const post = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
      const src = file.open();
      async function* body() {
        yield pre;
        for await (const c of src) yield c as Buffer;
        yield post;
      }
      // Fallback only: some DSM builds read _sid for Upload from the query string.
      const url = this.url(path) + (sidInQuery ? `?api=SYNO.FileStation.Upload&version=${version}&method=upload&_sid=${encodeURIComponent(session.sid)}` : "");
      let res;
      try {
        res = await request(url, {
          method: "POST",
          dispatcher: this.dispatcher,
          body: Readable.from(body()),
          headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(pre.length + file.size + post.length), ...sessionHeaders(session) },
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
        });
      } catch (err) {
        src.destroy();
        this.log.warn({ err: safeErr(err) }, "DSM upload request failed");
        throw new AppError("DSM_UNREACHABLE", describeNetworkError(err), { cause: err });
      }
      const text = await res.body.text();
      if (res.statusCode >= 400) throw new AppError("DSM_ERROR", `The NAS returned HTTP ${res.statusCode} for the upload.`);
      try {
        return JSON.parse(text) as DsmEnvelope<unknown>;
      } catch {
        throw new AppError("DSM_ERROR", "The NAS returned an unexpected response to the upload.");
      }
    };
    let env = await attempt(false);
    if (!env.success && env.error && (env.error.code === 119 || env.error.code === 106 || env.error.code === 101)) {
      this.log.info({ dsmCode: env.error.code }, "upload: retrying with _sid in the query string");
      env = await attempt(true);
    }
    if (!env.success) throw mapFileStationError(env.error?.code ?? 100, nestedCode(env.error?.errors));
    return env.data;
  }

  /**
   * Call a DSM API that returns a binary body (e.g. Download). The body is
   * returned as a stream and never buffered. DSM signals failures either with
   * a JSON envelope or a non-2xx status, so both are checked.
   */
  async stream(api: string, method: string, params: Params, session: DsmSession, headers: Record<string, string> = {}): Promise<DsmStreamResponse> {
    const { path, version } = await this.resolve(api);
    const res = await this.raw(this.url(path), toForm({ api, version, method, ...params, ...sessionParams(session) }), { ...sessionHeaders(session), ...headers }, true);
    const ctype = String(res.headers["content-type"] ?? "");
    const isAttachment = res.headers["content-disposition"] !== undefined;
    const length = Number(res.headers["content-length"] ?? NaN);
    // A DSM error envelope is small JSON without Content-Disposition. Only then
    // do we buffer (bounded) to inspect it; real files always stream.
    if (!isAttachment && ctype.includes("application/json") && (Number.isNaN(length) || length < 64 * 1024)) {
      const text = await res.body.text();
      let env: DsmEnvelope<unknown> | null = null;
      try {
        env = JSON.parse(text) as DsmEnvelope<unknown>;
      } catch {
        /* not an envelope */
      }
      if (env && typeof env === "object" && "success" in env && !env.success) {
        throw mapFileStationError(env.error?.code ?? 100);
      }
      return { statusCode: res.statusCode, headers: res.headers, body: Readable.from([Buffer.from(text)]) };
    }
    if (res.statusCode === 404) {
      res.body.resume();
      throw new AppError("NOT_FOUND", "That file does not exist, or you don't have permission to read it.");
    }
    if (res.statusCode >= 400 && res.statusCode !== 416) {
      res.body.resume();
      throw new AppError("DSM_ERROR", `The NAS returned HTTP ${res.statusCode}.`);
    }
    return { statusCode: res.statusCode, headers: res.headers, body: res.body as unknown as Readable };
  }

  private async post<T>(url: string, body: URLSearchParams, headers: Record<string, string> = {}): Promise<DsmEnvelope<T>> {
    const res = await this.raw(url, body, headers, false);
    const text = await res.body.text();
    if (res.statusCode >= 400) {
      throw new AppError("DSM_ERROR", `The NAS returned HTTP ${res.statusCode}.`);
    }
    try {
      return JSON.parse(text) as DsmEnvelope<T>;
    } catch {
      throw new AppError("DSM_ERROR", "The NAS returned an unexpected response. Is DSM_URL pointing at DSM?");
    }
  }

  private async raw(url: string, body: URLSearchParams, headers: Record<string, string>, streaming: boolean) {
    try {
      return await request(url, {
        method: "POST",
        dispatcher: this.dispatcher,
        body: body.toString(),
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8", ...headers },
        headersTimeout: this.timeoutMs,
        // Streaming bodies (downloads) may legitimately take a long time; only
        // abort if the NAS stops sending data for this long.
        bodyTimeout: streaming ? 5 * 60_000 : this.timeoutMs,
      });
    } catch (err) {
      this.log.warn({ err: safeErr(err) }, "DSM request failed");
      throw new AppError("DSM_UNREACHABLE", describeNetworkError(err), { cause: err });
    }
  }
}

/** File names in a multipart header: quotes, CR/LF and backslashes can't break out. */
function multipartName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f"\\]/g, "_");
}

function sessionParams(session: DsmSession): Params {
  return { _sid: session.sid };
}

/** If a session ever carries a SynoToken, DSM expects it as a header, not a body param. */
function sessionHeaders(session: DsmSession): Record<string, string> {
  return session.synoToken ? { "x-syno-token": session.synoToken } : {};
}

/** DSM v2+ FileStation params are JSON-encoded strings. Callers pass them pre-encoded. */
function toForm(params: Params): URLSearchParams {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "") continue;
    out.set(k, String(v));
  }
  return out;
}

function describeNetworkError(err: unknown): string {
  const code = (err as { code?: string; cause?: { code?: string } })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
  switch (code) {
    case "ECONNREFUSED":
      return "Could not connect to DSM (connection refused). Check DSM_URL and that DSM's port is reachable from the container.";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Could not resolve the DSM host name in DSM_URL.";
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
    case "UND_ERR_HEADERS_TIMEOUT":
      return "Timed out waiting for DSM.";
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
    case "CERT_HAS_EXPIRED":
      return `DSM's TLS certificate could not be verified (${code}). Provide DSM_CA_FILE, or see docs/DEPLOYMENT.md.`;
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "No route to DSM from the container. If DSM's firewall is on, allow the Docker subnet (e.g. 172.16.0.0/12) to reach DSM's port.";
    case "ECONNRESET":
    case "UND_ERR_SOCKET":
      return "DSM closed the connection. Check that DSM_URL uses the right protocol for the port (http for 5000, https for 5001).";
    default:
      return `Could not reach DSM${code ? ` (${code})` : ""}.`;
  }
}

/** Strip anything that might carry secrets from an error before logging. */
export function safeErr(err: unknown): { name?: string; message?: string; code?: unknown } {
  if (err instanceof AppError) return { name: err.name, message: err.message, code: err.dsmCode };
  if (err instanceof Error) return { name: err.name, message: err.message, code: (err as { code?: unknown }).code };
  return { message: String(err) };
}
