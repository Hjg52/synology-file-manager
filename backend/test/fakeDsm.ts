import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomBytes } from "node:crypto";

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
  /** Unix seconds; what DSM reports as "last change time". */
  ctime?: number;
  mtime?: number;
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
  /** Trusted-device tokens (2-step verification) -> account. */
  deviceTokens = new Map<string, string>();
  logins: { account: string; otp: boolean; device: boolean }[] = [];
  /** Simulates a DSM password change. */
  passwords = new Map<string, string>();
  requests: RecordedRequest[] = [];
  /** Override API map for discovery tests. */
  apiOverride: Record<string, unknown> | null = null;
  authMaxVersion = 7;
  /** Whether Download honours HTTP Range (undocumented; unknown on real DSM). */
  honourRange = true;
  /** Cut the next N plain (non-.sfm) downloads short, like a DSM that drops a stalled download. */
  dropDownloads = 0;
  thumbRequests = 0;
  /** Dev only: real image bytes for screenshots. */
  assetFor?: (path: string) => Buffer | undefined;
  /** Per-instance, mutable copy of the tree (write operations change it). */
  tree: Record<string, Entry[]> = structuredClone(TREE);
  private bgTasks = new Map<string, { sid: string; error?: { code: number; errors?: unknown }; results?: unknown[] }>();
  /** Upload simulation: where DSM reads _sid from ("body" or "query"). */
  uploadSidFrom: "body" | "query" = "body";
  /** Like DSM's Recycle Bin: deletes move items to "/<share>/#recycle/<same path>". */
  recycleBin = false;
  uploads: { path: string; name: string; bytes: number; overwrite?: string; mtime?: string }[] = [];
  /** Store the next N uploads with one byte flipped (to test verification). */
  corruptUploads = 0;
  /** Answer the next N uploads with a dropped connection after storing the file (lost reply). */
  dropUploadReplies = 0;
  /** Pretend this DSM has no SYNO.FileStation.MD5. */
  noMd5 = false;
  md5Requests = 0;
  md5Paths: string[] = [];
  /** Files DSM refuses to hash. */
  md5Fails = new Set<string>();
  /** Keep MD5 tasks "still running". */
  md5Hold = false;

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
    const raw = Buffer.concat(chunks);
    const ctype = String(req.headers["content-type"] ?? "");
    let filePart: { name: string; data: Buffer } | undefined;
    let params: URLSearchParams;
    if (ctype.startsWith("multipart/form-data")) {
      const parsed = parseMultipart(raw, /boundary=(.+)$/.exec(ctype)![1]!);
      params = parsed.fields;
      filePart = parsed.file;
      // Query-string params (if any) fill in what the body doesn't carry.
      for (const [k, v] of u.searchParams) if (!params.has(k)) params.set(k, v);
      if (this.uploadSidFrom === "query" && !u.searchParams.has("_sid")) params.delete("_sid");
      if (Number(req.headers["content-length"]) !== raw.length) return void res.writeHead(400).end();
    } else {
      params = new URLSearchParams(req.method === "POST" ? raw.toString() : u.search);
    }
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
          "SYNO.FileStation.CreateFolder": fsApi,
          "SYNO.FileStation.Rename": fsApi,
          "SYNO.FileStation.CopyMove": { path: "entry.cgi", minVersion: 1, maxVersion: 3 },
          "SYNO.FileStation.Delete": fsApi,
          "SYNO.FileStation.Search": fsApi,
          "SYNO.FileStation.DirSize": fsApi,
          "SYNO.FileStation.Upload": { path: "entry.cgi", minVersion: 1, maxVersion: 3 },
          ...(this.noMd5 ? {} : { "SYNO.FileStation.MD5": fsApi }),
        },
      });
    }
    if (u.pathname !== "/webapi/entry.cgi") return json({}, 404);

    const api = params.get("api");
    const method = params.get("method");

    if (api === "SYNO.API.Auth" && method === "login") {
      const user = USERS[params.get("account") ?? ""];
      if (!user || (this.passwords.get(params.get("account")!) ?? user.password) !== params.get("passwd")) return fail(400);
      const account = params.get("account")!;
      const presented = params.get("device_id");
      const trusted = presented ? this.deviceTokens.get(presented) === account : false;
      if (presented && !params.get("device_name")) return fail(101);
      if (user.otp && !trusted) {
        const otp = params.get("otp_code");
        if (!otp) return fail(403);
        if (otp !== user.otp) return fail(404);
      }
      const sid = "sid-" + randomBytes(12).toString("hex");
      const data: Record<string, string> = { sid };
      // Like DSM: a trusted-device token is only issued with a valid OTP.
      if (user.otp && !trusted && params.get("enable_device_token") === "yes") {
        const did = "did-" + randomBytes(12).toString("hex");
        this.deviceTokens.set(did, account);
        data.device_id = did;
      }
      this.logins.push({ account, otp: Boolean(params.get("otp_code")), device: Boolean(presented) });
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
      // Two volumes: media lives on its own, smaller one.
      const vol = (n: string) => (n === "media" ? { freespace: 200e9, totalspace: 1e12, readonly: false } : { freespace: 1.5e12, totalspace: 4e12, readonly: false });
      const shares = user.shares.map((n) => ({ name: n, path: `/${n}`, isdir: true, additional: { perm: { acl: { read: true, write: n !== "media", del: true } }, volume_status: vol(n) } }));
      return json({ success: true, data: { shares, total: shares.length, offset: 0 } });
    }
    const allowed = (p: string) => user.shares.includes(p.split("/")[1] ?? "");
    if (api === "SYNO.FileStation.List" && method === "list") {
      const folder = JSON.parse(params.get("folder_path") ?? '""') as string;
      if (!allowed(folder)) return fail(407);
      const entries = this.tree[folder];
      if (!entries) return fail(408);
      const files = entries.map((e) => ({
        name: e.name,
        path: `${folder}/${e.name}`,
        isdir: e.isdir,
        additional: { size: e.size ?? 0, type: e.isdir ? "" : e.name.split(".").pop()?.toUpperCase(), time: { mtime: e.mtime ?? 1700000000, crtime: 1690000000, ctime: e.ctime ?? 1700000000 }, perm: { acl: { read: true, write: true, del: true } } },
      }));
      const offset = Number(params.get("offset") ?? 0);
      const limit = Number(params.get("limit") ?? 0) || files.length;
      return json({ success: true, data: { files: files.slice(offset, offset + limit), total: files.length, offset } });
    }
    if (api === "SYNO.FileStation.List" && method === "getinfo") {
      const paths = JSON.parse(params.get("path") ?? "[]") as string[];
      const files = paths.map((p) => {
        const e = allowed(p) ? this.find(p) : undefined;
        if (!e) return { path: p, name: baseOf(p), code: 408 };
        return { name: e.name, path: p, isdir: e.isdir, additional: { size: e.size ?? 0, time: { mtime: e.mtime ?? 1700000000, crtime: 1690000000 } } };
      });
      if (paths.some((p) => !allowed(p))) return fail(407);
      return json({ success: true, data: { files } });
    }
    const writable = (p: string) => allowed(p) && p.split("/")[1] !== "media";
    const J = <T,>(k: string, d: T): T => JSON.parse(params.get(k) ?? JSON.stringify(d)) as T;
    const newTask = (t: { error?: { code: number; errors?: unknown }; results?: unknown[] }) => {
      const id = "FileStation_" + randomBytes(6).toString("hex");
      this.bgTasks.set(id, { sid, ...t });
      return id;
    };
    const ownTask = () => {
      const t = this.bgTasks.get(J("taskid", ""));
      return t && t.sid === sid ? t : undefined;
    };

    if (api === "SYNO.FileStation.CreateFolder" && method === "create") {
      const parent = J<string[]>("folder_path", [])[0] ?? "";
      const name = J<string[]>("name", [])[0] ?? "";
      if (!writable(parent)) return json({ success: false, error: { code: 1100, errors: [{ code: 407, path: parent }] } });
      if (!this.tree[parent]) return fail(408);
      if (this.find(`${parent}/${name}`)) return fail(1100);
      this.tree[parent]!.push({ name, isdir: true });
      this.tree[`${parent}/${name}`] = [];
      return json({ success: true, data: { folders: [{ isdir: true, name, path: `${parent}/${name}` }] } });
    }
    if (api === "SYNO.FileStation.Rename" && method === "rename") {
      const p = J<string[]>("path", [])[0] ?? "";
      const name = J<string[]>("name", [])[0] ?? "";
      if (!writable(p)) return json({ success: false, error: { code: 1200, errors: [{ code: 407, path: p }] } });
      const entry = this.find(p);
      if (!entry) return fail(408);
      const target = `${dirOf(p)}/${name}`;
      if (this.find(target)) return json({ success: false, error: { code: 1200, errors: [{ code: 414, path: target }] } });
      this.moveTree(p, target);
      entry.name = name;
      return json({ success: true, data: { files: [{ isdir: entry.isdir, name, path: target }] } });
    }
    if (api === "SYNO.FileStation.CopyMove" && method === "start") {
      const paths = J<string[]>("path", []);
      const dest = J<string>("dest_folder_path", "");
      const move = params.get("remove_src") === "true";
      const overwrite = params.get("overwrite") === "true";
      if (!this.tree[dest]) return fail(1002);
      let error: { code: number; errors?: unknown } | undefined;
      if (!writable(dest) || paths.some((p) => !allowed(p) || (move && !writable(p)))) error = { code: move ? 1001 : 1000, errors: [{ code: 407 }] };
      else if (paths.some((p) => !this.find(p))) error = { code: 408 };
      else if (!overwrite && paths.some((p) => this.find(`${dest}/${baseOf(p)}`))) error = { code: 1003 };
      else {
        for (const p of paths) {
          const target = `${dest}/${baseOf(p)}`;
          if (this.find(target)) this.remove(target);
          const entry = structuredClone(this.find(p)!);
          this.copyTree(p, target);
          this.tree[dest]!.push(entry);
          if (move) this.remove(p);
        }
      }
      return json({ success: true, data: { taskid: newTask({ error }) } });
    }
    if (api === "SYNO.FileStation.CopyMove" && method === "status") {
      const t = ownTask();
      if (!t) return fail(599);
      return json({ success: true, data: { finished: true, progress: 1, ...(t.error ? { error: t.error } : {}) } });
    }
    if (api === "SYNO.FileStation.Delete" && method === "start") {
      const paths = J<string[]>("path", []);
      let error: { code: number; errors?: unknown } | undefined;
      const denied = paths.find((p) => !writable(p));
      if (denied) error = { code: 900, errors: [{ code: 407, path: denied }] };
      else for (const p of paths) this.deleteItem(p);
      return json({ success: true, data: { taskid: newTask({ error }) } });
    }
    if (api === "SYNO.FileStation.Delete" && method === "status") {
      const t = ownTask();
      if (!t) return fail(599);
      return json({ success: true, data: { finished: true, progress: 1, ...(t.error ? { error: t.error } : {}) } });
    }
    if ((api === "SYNO.FileStation.CopyMove" || api === "SYNO.FileStation.Delete" || api === "SYNO.FileStation.Search") && (method === "stop" || method === "clean")) {
      if (!ownTask()) return fail(599);
      if (method === "clean") this.bgTasks.delete(J("taskid", ""));
      return json({ success: true });
    }
    if (api === "SYNO.FileStation.Search" && method === "start") {
      const folder = J<string[]>("folder_path", [])[0] ?? "";
      if (!allowed(folder)) return fail(407);
      const pattern = J<string>("pattern", "").toLowerCase();
      const sizeFrom = Number(params.get("size_from") ?? 0);
      const onlyFiles = J<string>("filetype", "all") === "file";
      const results: unknown[] = [];
      for (const [dir, entries] of Object.entries(this.tree)) {
        if (dir !== folder && !dir.startsWith(folder + "/")) continue;
        for (const e of entries) {
          if (!e.name.toLowerCase().includes(pattern)) continue;
          if (onlyFiles && e.isdir) continue;
          if (sizeFrom && (e.isdir || (e.size ?? 0) < sizeFrom)) continue;
          results.push({ name: e.name, path: `${dir}/${e.name}`, isdir: e.isdir, additional: { size: e.size ?? 0, time: { mtime: e.mtime ?? 1700000000 } } });
        }
      }
      // Like DSM: results come back sorted when asked (applied in "list").
      return json({ success: true, data: { taskid: newTask({ results }) } });
    }
    if (api === "SYNO.FileStation.DirSize" && method === "start") {
      const folder = J<string[]>("path", [])[0] ?? "";
      if (!allowed(folder)) return fail(407);
      if (!this.tree[folder]) return fail(408);
      let size = 0, files = 0, dirs = 0;
      for (const [dir, entries] of Object.entries(this.tree)) {
        if (dir !== folder && !dir.startsWith(folder + "/")) continue;
        for (const e of entries) {
          if (e.isdir) dirs++;
          else (files++, (size += e.size ?? 0));
        }
      }
      return json({ success: true, data: { taskid: newTask({ results: [{ size, files, dirs }] }) } });
    }
    if (api === "SYNO.FileStation.DirSize" && (method === "status" || method === "stop")) {
      const t = ownTask();
      if (!t) return fail(599);
      if (method === "stop") return json({ success: true });
      const r = (t.results?.[0] ?? { size: 0, files: 0, dirs: 0 }) as { size: number; files: number; dirs: number };
      return json({ success: true, data: { finished: true, total_size: r.size, num_file: r.files, num_dir: r.dirs } });
    }
    if (api === "SYNO.FileStation.Search" && method === "list") {
      const t = ownTask();
      if (!t) return fail(599);
      const offset = Number(params.get("offset") ?? 0);
      const limit = Number(params.get("limit") ?? 100);
      const all = [...(t.results ?? [])] as { additional: { size: number } }[];
      if (J<string>("sort_by", "") === "size") all.sort((a, b) => (b.additional.size - a.additional.size) * (J<string>("sort_direction", "asc") === "desc" ? 1 : -1));
      return json({ success: true, data: { finished: true, total: all.length, offset, files: all.slice(offset, offset + limit) } });
    }
    if (api === "SYNO.FileStation.MD5" && method === "start") {
      const p = J<string>("file_path", "");
      if (!allowed(p)) return fail(407);
      const e = this.find(p);
      if (!e || e.isdir) return fail(408);
      this.md5Requests++;
      this.md5Paths.push(p);
      if (this.md5Fails.has(p)) return fail(407);
      const md5 = createHash("md5").update(Buffer.from(e.content ?? "", "latin1")).digest("hex");
      return json({ success: true, data: { taskid: newTask({ results: [md5] }) } });
    }
    if (api === "SYNO.FileStation.MD5" && (method === "status" || method === "stop")) {
      const t = ownTask();
      if (!t) return fail(599);
      if (method === "stop") return json({ success: true });
      if (this.md5Hold) return json({ success: true, data: { finished: false } });
      return json({ success: true, data: { finished: true, md5: t.results?.[0] } });
    }
    if (api === "SYNO.FileStation.Upload" && method === "upload") {
      const dest = params.get("path") ?? "";
      if (!filePart) return fail(1802);
      if (!writable(dest)) return fail(407);
      if (!this.tree[dest]) return fail(408);
      const exists = this.find(`${dest}/${filePart.name}`);
      if (exists && params.get("overwrite") !== "true") return fail(1805);
      if (exists) this.remove(`${dest}/${filePart.name}`);
      const data = Buffer.from(filePart.data);
      if (this.corruptUploads > 0 && data.length) {
        this.corruptUploads--;
        data[0] = data[0]! ^ 0xff;
      }
      this.tree[dest]!.push({ name: filePart.name, isdir: false, size: data.length, content: data.toString("latin1") });
      this.uploads.push({ path: dest, name: filePart.name, bytes: filePart.data.length, overwrite: params.get("overwrite") ?? undefined, mtime: params.get("mtime") ?? undefined });
      if (this.dropUploadReplies > 0) {
        this.dropUploadReplies--;
        return void res.destroy();
      }
      return json({ success: true, data: {} });
    }

    if (api === "SYNO.FileStation.Download" && method === "download") {
      const paths = JSON.parse(params.get("path") ?? "[]") as string[];
      const p = paths[0] ?? "";
      const entry = this.find(p);
      if (paths.some((x) => !allowed(x))) return fail(407);
      if (!entry) return fail(408);
      if (paths.length > 1 || entry.isdir) {
        res.writeHead(200, { "content-type": "application/zip", "content-disposition": 'attachment; filename="x.zip"' });
        return res.end("ZIP:" + paths.join(","));
      }
      const body = this.assetFor?.(p) ?? Buffer.from(entry.content ?? "", "latin1");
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
      if (this.dropDownloads > 0 && !p.endsWith(".sfm") && body.length > 1) {
        this.dropDownloads--;
        res.write(body.subarray(0, Math.floor(body.length / 2)));
        return void setTimeout(() => res.destroy(), 5);
      }
      return res.end(body);
    }
    if (api === "SYNO.FileStation.Thumb" && method === "get") {
      const p = JSON.parse(params.get("path") ?? '""') as string;
      if (!allowed(p)) return fail(407);
      const entry = this.find(p);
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

  find(path: string): Entry | undefined {
    return this.tree[dirOf(path)]?.find((e) => e.name === baseOf(path));
  }

  private deleteItem(path: string): void {
    const m = /^(\/[^/]+)(\/.+)$/.exec(path);
    if (!this.recycleBin || !m || m[2]!.startsWith("/#recycle")) return this.remove(path);
    const entry = this.find(path);
    if (!entry) return;
    const to = `${m[1]}/#recycle${m[2]}`;
    // A rename changes the ctime of the item and of the folder it lands in.
    const now = Math.floor(Date.now() / 1000);
    // Make the folders on the way, as DSM does.
    let dir = m[1]!;
    for (const seg of ["#recycle", ...dirOf(m[2]!).split("/").filter(Boolean)]) {
      if (!this.find(`${dir}/${seg}`)) (this.tree[dir] ??= []).push({ name: seg, isdir: true, ctime: now });
      dir = `${dir}/${seg}`;
      this.tree[dir] ??= [];
    }
    if (entry.isdir && this.find(to)?.isdir) {
      // Already there (e.g. a file deleted from it earlier): merge.
      for (const child of [...(this.tree[path] ?? [])]) this.deleteItem(`${path}/${child.name}`);
      return this.remove(path);
    }
    if (this.find(to)) this.remove(to);
    this.tree[dir]!.push({ ...structuredClone(entry), ctime: now });
    const into = this.find(dir);
    if (into) into.ctime = now;
    if (entry.isdir) this.moveTree(path, to);
    this.remove(path);
  }

  private remove(path: string): void {
    const list = this.tree[dirOf(path)];
    if (list) this.tree[dirOf(path)] = list.filter((e) => e.name !== baseOf(path));
    for (const k of Object.keys(this.tree)) if (k === path || k.startsWith(path + "/")) delete this.tree[k];
  }

  private copyTree(from: string, to: string): void {
    for (const k of Object.keys(this.tree)) if (k === from || k.startsWith(from + "/")) this.tree[to + k.slice(from.length)] = structuredClone(this.tree[k]!);
  }

  private moveTree(from: string, to: string): void {
    this.copyTree(from, to);
    for (const k of Object.keys(this.tree)) if (k === from || k.startsWith(from + "/")) delete this.tree[k];
  }
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/"));
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Minimal multipart/form-data parser for the fake Upload endpoint. */
function parseMultipart(body: Buffer, boundary: string): { fields: URLSearchParams; file?: { name: string; data: Buffer } } {
  const fields = new URLSearchParams();
  let file: { name: string; data: Buffer } | undefined;
  const delim = Buffer.from(`--${boundary}`);
  let pos = body.indexOf(delim);
  const order: string[] = [];
  while (pos !== -1) {
    const start = pos + delim.length;
    if (body.subarray(start, start + 2).toString() === "--") break;
    const next = body.indexOf(delim, start);
    if (next === -1) break;
    const part = body.subarray(start + 2, next - 2);
    const sep = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, sep).toString("utf8");
    const data = part.subarray(sep + 4);
    const name = /name="([^"]*)"/.exec(head)?.[1] ?? "";
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    order.push(name);
    if (filename !== undefined) file = { name: filename, data };
    else fields.set(name, data.toString("utf8"));
    pos = next;
  }
  // DSM requires the file part to come last.
  if (file && order[order.length - 1] !== "file") return { fields };
  return { fields, file };
}
