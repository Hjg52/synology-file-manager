import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";

/**
 * TEST-ONLY stand-in for DSM's Web API, implementing the documented request
 * and response shapes (SYNO.API.Info, SYNO.API.Auth, SYNO.FileStation.*).
 * It is never used by the application at runtime.
 *
 * Users:
 *   alice / alice-pw  -> shares: home, docs, media (docs/private readable)
 *   bob   / bob-pw    -> shares: home only (docs denied by DSM with 407)
 *   carol / carol-pw  -> 2FA enabled, OTP 123456
 */

interface Entry {
  name: string;
  isdir: boolean;
  size?: number;
  content?: string;
}

const TREE: Record<string, Entry[]> = {
  "/home": [
    { name: "Notes", isdir: true },
    { name: "todo.txt", isdir: false, size: 11, content: "buy milk\n\n" },
  ],
  "/home/Notes": [{ name: "a.md", isdir: false, size: 3, content: "# a" }],
  "/docs": [
    { name: "report.pdf", isdir: false, size: 4, content: "%PDF" },
    { name: "private", isdir: true },
  ],
  "/docs/private": [{ name: "salary.xlsx", isdir: false, size: 2, content: "xx" }],
  "/media": [
    { name: "clip.mp4", isdir: false, size: 26, content: "abcdefghijklmnopqrstuvwxyz" },
    { name: "photo.jpg", isdir: false, size: 8, content: "JPEGDATA" },
    { name: "phone.heic", isdir: false, size: 4, content: "HEIC" },
    { name: "evil.svg", isdir: false, size: 30, content: "<svg onload=alert(1)></svg>" },
  ],
};

const USERS: Record<string, { password: string; shares: string[]; otp?: string }> = {
  alice: { password: "alice-pw", shares: ["home", "docs", "media"] },
  bob: { password: "bob-pw", shares: ["home"] },
  carol: { password: "carol-pw", shares: ["home"], otp: "123456" },
};

export interface RecordedRequest {
  url: string;
  method: string;
  params: URLSearchParams;
}

export class FakeDsm {
  server!: Server;
  url = "";
  sessions = new Map<string, { user: string; expired: boolean; token?: string }>();
  requests: RecordedRequest[] = [];
  /** Override API map for discovery tests. */
  apiOverride: Record<string, unknown> | null = null;
  authMaxVersion = 7;
  /** Whether Download honours HTTP Range (undocumented; unknown on real DSM). */
  honourRange = true;
  thumbRequests = 0;
  /** Dev only: real image bytes for screenshots. */
  assetFor?: (path: string) => Buffer | undefined;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Simulate DSM expiring a session (e.g. DSM-side timeout or admin kick). */
  expireAll(): void {
    for (const s of this.sessions.values()) s.expired = true;
  }

  sidFor(user: string): string | undefined {
    for (const [sid, s] of this.sessions) if (s.user === user && !s.expired) return sid;
    return undefined;
  }

  private async handle(req: IncomingMessage, res: import("node:http").ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const u = new URL(req.url ?? "/", "http://x");
    const params = new URLSearchParams(req.method === "POST" ? Buffer.concat(chunks).toString() : u.search);
    this.requests.push({ url: req.url ?? "", method: req.method ?? "", params });

    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const fail = (code: number) => json({ success: false, error: { code } });

    if (u.pathname === "/webapi/query.cgi") {
      if (params.get("api") !== "SYNO.API.Info") return fail(102);
      const fsApi = { path: "entry.cgi", minVersion: 1, maxVersion: 2 };
      return json({
        success: true,
        data: this.apiOverride ?? {
          "SYNO.API.Auth": { path: "entry.cgi", minVersion: 1, maxVersion: this.authMaxVersion },
          "SYNO.FileStation.Info": fsApi,
          "SYNO.FileStation.List": fsApi,
          "SYNO.FileStation.Download": fsApi,
          "SYNO.FileStation.Thumb": { path: "entry.cgi", minVersion: 1, maxVersion: 3 },
        },
      });
    }
    if (u.pathname !== "/webapi/entry.cgi") return json({}, 404);

    const api = params.get("api");
    const method = params.get("method");

    if (api === "SYNO.API.Auth" && method === "login") {
      const user = USERS[params.get("account") ?? ""];
      if (!user || user.password !== params.get("passwd")) return fail(400);
      if (user.otp) {
        const otp = params.get("otp_code");
        if (!otp) return fail(403);
        if (otp !== user.otp) return fail(404);
      }
      const sid = "sid-" + randomBytes(12).toString("hex");
      const data: Record<string, string> = { sid };
      if (params.get("enable_syno_token") === "yes") data.synotoken = "tok-" + randomBytes(6).toString("hex");
      this.sessions.set(sid, { user: params.get("account")!, expired: false, token: data.synotoken });
      return json({ success: true, data });
    }

    // Everything else requires a session.
    const sid = params.get("_sid") ?? "";
    const sess = this.sessions.get(sid);
    if (!sess) return fail(119);
    if (sess.expired) return fail(106);
    // Observed on a real DS223: once a SynoToken is issued it must arrive as
    // the X-SYNO-TOKEN header or a query parameter; a POST-body value is ignored (119).
    if (sess.token && req.headers["x-syno-token"] !== sess.token && u.searchParams.get("SynoToken") !== sess.token) return fail(119);
    const user = USERS[sess.user]!;

    if (api === "SYNO.API.Auth" && method === "logout") {
      this.sessions.delete(sid);
      return json({ success: true });
    }
    if (api === "SYNO.FileStation.Info" && method === "get") {
      return json({ success: true, data: { hostname: "fake-ds223", is_manager: false, support_sharing: true } });
    }
    if (api === "SYNO.FileStation.List" && method === "list_share") {
      const shares = user.shares.map((n) => ({ name: n, path: `/${n}`, isdir: true, additional: { perm: { acl: { read: true, write: n !== "media", del: true } } } }));
      return json({ success: true, data: { shares, total: shares.length, offset: 0 } });
    }
    const allowed = (p: string) => user.shares.includes(p.split("/")[1] ?? "");
    if (api === "SYNO.FileStation.List" && method === "list") {
      const folder = JSON.parse(params.get("folder_path") ?? '""') as string;
      if (!allowed(folder)) return fail(407);
      const entries = TREE[folder];
      if (!entries) return fail(408);
      const files = entries.map((e) => ({
        name: e.name,
        path: `${folder}/${e.name}`,
        isdir: e.isdir,
        additional: { size: e.size ?? 0, type: e.isdir ? "" : e.name.split(".").pop()?.toUpperCase(), time: { mtime: 1700000000, crtime: 1690000000 }, perm: { acl: { read: true, write: true, del: true } } },
      }));
      return json({ success: true, data: { files, total: files.length, offset: 0 } });
    }
    if (api === "SYNO.FileStation.Download" && method === "download") {
      const paths = JSON.parse(params.get("path") ?? "[]") as string[];
      const p = paths[0] ?? "";
      const dir = p.slice(0, p.lastIndexOf("/"));
      const entry = TREE[dir]?.find((e) => e.name === p.slice(p.lastIndexOf("/") + 1));
      if (!allowed(p)) return fail(407);
      if (!entry || entry.isdir) return fail(408);
      const body = this.assetFor?.(p) ?? Buffer.from(entry.content ?? "");
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
      if (m && this.honourRange) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "content-length": String(end - start + 1),
          "content-range": `bytes ${start}-${end}/${body.length}`,
          "content-disposition": `attachment; filename="${entry.name}"`,
        });
        return res.end(body.subarray(start, end + 1));
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
        "content-disposition": `attachment; filename="${entry.name}"`,
        "x-internal-dsm": "should-not-leak",
      });
      return res.end(body);
    }
    if (api === "SYNO.FileStation.Thumb" && method === "get") {
      const p = JSON.parse(params.get("path") ?? '""') as string;
      if (!allowed(p)) return fail(407);
      const dir = p.slice(0, p.lastIndexOf("/"));
      const entry = TREE[dir]?.find((e) => e.name === p.slice(p.lastIndexOf("/") + 1));
      if (!entry) {
        res.writeHead(404);
        return res.end();
      }
      this.thumbRequests++;
      const asset = this.assetFor?.(p);
      res.writeHead(200, { "content-type": "image/jpeg" });
      if (asset) return res.end(asset);
      return res.end(`THUMB:${JSON.parse(params.get("size") ?? '"small"')}:${entry.name}`);
    }
    return fail(103);
  }
}
