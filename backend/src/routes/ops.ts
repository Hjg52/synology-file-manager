import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, desc, eq, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { Services } from "../app.js";
import { AppError } from "../errors.js";
import { favourites, recents } from "../db/schema.js";
import { baseName, contentDisposition, DsmPath, FileName } from "../security/paths.js";
import { CHUNK_BODY_LIMIT } from "../ops/uploads.js";
import { requireSession } from "./guard.js";
import { pathFromRef, refFor, RefsQuery } from "../security/refs.js";
import { norm, recycleCopyOf } from "../locks/locks.js";
import type { FileStation } from "../synology/filestation.js";
import type { DsmSession } from "../synology/client.js";
import { isFatal, listAll } from "../ops/trash.js";
import { guardBusyTree, guardPath, guardTree, presentItems, vaultAt } from "./locks.js";

/**
 * Write operations and other per-user features. Every NAS call uses the
 * caller's own DSM session; DSM decides what is allowed. These routes only
 * validate input shape and keep track of the user's own background work.
 */

const Paths = z.array(DsmPath).min(1, "Choose at least one item.").max(500, "Too many items selected (max 500).");
const FolderBody = z.object({ parent: DsmPath, name: FileName });
const RenameBody = z.object({ path: DsmPath, name: FileName });
const BatchRenameBody = z.object({
  // Names are checked one by one, so a bad one is reported and skipped, not a failed request.
  items: z.array(z.object({ path: DsmPath, name: z.string().max(2000) })).min(1, "Choose at least one file.").max(500, "Too many files selected (max 500)."),
  dryRun: z.boolean(),
});
const TransferBody = z.object({ paths: Paths, dest: DsmPath, mode: z.enum(["copy", "move"]), overwrite: z.boolean().default(false) });
const DeleteBody = z.object({ paths: Paths });
const IdParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/, "Invalid id.") });
const SearchBody = z.object({ path: DsmPath, query: z.string().trim().min(1, "Type something to search for.").max(200) });
const SearchQuery = z.object({ offset: z.coerce.number().int().min(0).max(1_000_000).default(0), limit: z.coerce.number().int().min(1).max(500).default(200) });
const UploadCreate = z.object({
  dest: DsmPath,
  name: FileName,
  size: z.number().int().min(0).max(2 ** 50),
  mtime: z.number().int().min(0).max(4_102_444_800_000).optional(),
  overwrite: z.boolean().default(false),
  /** Text editor (TD-039): only replace the file if the NAS copy still has this SHA-256; otherwise fail with CHANGED. */
  expectSha256: z.string().regex(/^[0-9a-f]{64}$/, "Invalid file version.").optional(),
  /** false: always start from nothing and never offer this upload for resuming. */
  resume: z.boolean().default(true),
});
const UploadCheck = z.object({ dest: DsmPath, names: z.array(FileName).min(1).max(200) });
const ChunkQuery = z.object({ offset: z.coerce.number().int().min(0).max(2 ** 50) });
const ChunkHeaders = z.object({
  /** Decoded length of the chunk. Required when the body is compressed; defaults to Content-Length. */
  "x-chunk-length": z.coerce.number().int().min(0).max(2 ** 50).optional(),
  "x-chunk-sha256": z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "Invalid chunk checksum.").optional(),
  "content-encoding": z.enum(["gzip", "identity"]).optional(),
});
const FavBody = z.object({ path: DsmPath, isDir: z.boolean() });
const FavRemove = z.object({ path: DsmPath });
const RecentBody = z.object({ path: DsmPath });
const MAX_FAVOURITES = 200;
const MAX_RECENTS = 12;

const isShareRoot = (p: string) => p.split("/").length === 2;
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const userKey = (req: FastifyRequest) => req.appSession!.username.toLowerCase();

export const opsRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", requireSession(s));
    app.addHook("onSend", async (_req, reply, payload) => {
      if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
      return payload;
    });
    // Upload chunks arrive as raw bytes; hand the stream straight to the
    // upload manager (it enforces the declared length) instead of buffering.
    app.addContentTypeParser("application/octet-stream", { bodyLimit: CHUNK_BODY_LIMIT }, (_req, payload, done) => done(null, payload));

    /** Audit a file operation. Paths in or at a locked folder are not written down. */
    const op = async (req: FastifyRequest, name: string, detail: string, paths: string[]) => {
      let hidden = false;
      for (const p of paths) if (await s.locks.inLockedArea(req.appSession!.username, p)) hidden = true;
      s.audit.record({ event: "file_op", outcome: "success", username: req.appSession!.username, ip: req.ip, detail: `${name}: ${hidden ? "(locked folder)" : detail}` });
    };
    const user = (req: FastifyRequest) => req.appSession!.username;
    const files = () => s.files!;
    const dsmOf = (req: FastifyRequest) => req.appSession!.dsm;

    // --- Simple, synchronous operations ------------------------------------
    app.post("/folder", async (req) => {
      const b = FolderBody.parse(req.body);
      await guardPath(s, req, b.parent);
      const v = await vaultAt(s, req, b.parent);
      if (v) {
        const item = await s.vaults!.mkdir(dsmOf(req), v.lock, v.fk, v.rel, b.name);
        await op(req, "create_folder", "(encrypted folder)", [b.parent]);
        return { item: { ...item, ref: refFor(s, req, item.path) } };
      }
      const item = await files().createFolder(dsmOf(req), b.parent, b.name);
      await op(req, "create_folder", `${b.parent}/${b.name}`, [b.parent]);
      return { item: { ...item, ref: refFor(s, req, item.path) } };
    });

    app.post("/rename", async (req) => {
      const b = RenameBody.parse(req.body);
      if (isShareRoot(b.path)) throw new AppError("INVALID_REQUEST", "Shared folders can only be renamed in DSM.");
      await guardPath(s, req, b.path);
      guardBusyTree(s, b.path);
      const v = await vaultAt(s, req, b.path);
      if (v && v.rel) {
        const item = await s.vaults!.rename(dsmOf(req), v.lock, v.fk, v.rel, b.name);
        await op(req, "rename", "(encrypted folder)", [b.path]);
        return { item: { ...item, ref: refFor(s, req, item.path) } };
      }
      const item = await files().rename(dsmOf(req), b.path, b.name);
      // Locks on (or inside) the renamed folder follow it to its new name.
      await s.locks.moved(user(req), b.path, item.path);
      await op(req, "rename", `${b.path} -> ${b.name}`, [item.path]);
      // The old name no longer exists: drop it from the user's recents.
      await s.db.delete(recents).where(and(eq(recents.username, userKey(req)), eq(recents.path, b.path)));
      return { item: { ...item, ref: refFor(s, req, item.path) } };
    });

    /**
     * Batch rename (TD-041). The browser sends the exact new names it shows;
     * `dryRun` checks them without changing anything, and applying runs the
     * same checks again on a fresh listing. A name that is taken is skipped,
     * even if the file holding it is being renamed in the same batch.
     */
    app.post("/rename-batch", { bodyLimit: 4 * 1024 * 1024 }, async (req) => {
      const b = BatchRenameBody.parse(req.body);
      const dsm = dsmOf(req);
      const parents = new Set<string>();
      for (const i of b.items) {
        if (isShareRoot(i.path)) throw new AppError("INVALID_REQUEST", "Shared folders can only be renamed in DSM.");
        await guardPath(s, req, i.path);
        parents.add(parentOf(i.path));
      }
      for (const p of parents) if (await vaultAt(s, req, p)) throw new AppError("INVALID_REQUEST", "Renaming several files at once isn't available inside encrypted folders yet. Rename them one at a time.");

      const folders = new Map<string, { isDir: Map<string, boolean>; taken: Set<string> }>();
      for (const p of parents) {
        const all = await listAll(files(), dsm, p);
        folders.set(p, { isDir: new Map(all.map((i) => [i.name.normalize("NFC"), i.isDir])), taken: new Set(all.map((i) => norm(i.name))) });
      }
      type Status = "ok" | "renamed" | "same" | "taken" | "invalid" | "folder" | "missing" | "failed";
      const results: { path: string; status: Status; message?: string }[] = [];
      let renamed = 0;
      for (const { path, name: raw } of b.items) {
        const add = (status: Status, message?: string) => void results.push({ path, status, ...(message ? { message } : {}) });
        const old = baseName(path);
        const { isDir, taken } = folders.get(parentOf(path))!;
        const valid = FileName.safeParse(raw);
        const name = valid.success ? valid.data : "";
        if (!isDir.has(old)) add("missing", "It's no longer there.");
        else if (isDir.get(old)) add("folder", "Folders aren't renamed.");
        else if (!valid.success) add("invalid", valid.error.issues[0]?.message);
        else if (name === old) add("same");
        // Compared without case: names that differ only in case clash on Windows and Mac.
        else if (taken.has(norm(name)) && norm(name) !== norm(old)) add("taken", "That name is already taken.");
        else if (b.dryRun) {
          taken.add(norm(name));
          add("ok");
        } else {
          try {
            const item = await files().rename(dsm, path, name);
            taken.add(norm(name));
            renamed++;
            add("renamed");
            const me = userKey(req);
            await s.db.delete(recents).where(and(eq(recents.username, me), eq(recents.path, path)));
            await s.db.delete(favourites).where(and(eq(favourites.username, me), eq(favourites.path, item.path)));
            await s.db.update(favourites).set({ path: item.path, name: item.name }).where(and(eq(favourites.username, me), eq(favourites.path, path)));
          } catch (e) {
            if (isFatal(e)) throw e;
            add("failed", (e as AppError).message);
          }
        }
      }
      if (!b.dryRun && renamed) await op(req, "rename", `${renamed} file(s) in ${[...parents].slice(0, 3).join(", ")}`, [...parents]);
      return { results };
    });

    // --- Background tasks: copy, move, delete -------------------------------
    app.post("/transfer", async (req) => {
      const b = TransferBody.parse(req.body);
      for (const p of b.paths) {
        if (isShareRoot(p) && b.mode === "move") throw new AppError("INVALID_REQUEST", "Shared folders can't be moved.");
        if (b.dest === p || b.dest.startsWith(p + "/")) throw new AppError("INVALID_REQUEST", "A folder can't be copied or moved into itself.");
        if (b.mode === "move" && parentOf(p) === b.dest) throw new AppError("INVALID_REQUEST", "Those items are already in that folder.");
        await guardTree(s, req, p);
        // A lock is tied to the folder's location; moving would silently drop it.
        if (b.mode === "move" && (await s.locks.containsLock(user(req), p))) {
          throw new AppError("CONFLICT", "A locked folder can't be moved. Remove its lock first, move it, then lock it again.");
        }
      }
      await guardPath(s, req, b.dest);
      for (const p of [...b.paths, b.dest]) {
        if (await vaultAt(s, req, p)) throw new AppError("CONFLICT", "Copying or moving into, out of or inside an encrypted folder isn't supported yet. Download and upload instead.");
      }
      const dsmTaskId = await files().copyMoveStart(dsmOf(req), b.paths, b.dest, b.mode === "move", b.overwrite);
      const task = s.tasks.add({ owner: req.appSession!.id, username: req.appSession!.username, kind: b.mode, dsmTaskId, label: `${b.paths.length} item(s) to ${b.dest}` });
      await op(req, b.mode, `${b.paths.length} item(s) [${b.paths.slice(0, 5).join(", ")}${b.paths.length > 5 ? ", …" : ""}] -> ${b.dest}${b.overwrite ? " (overwrite)" : ""}`, [...b.paths, b.dest]);
      return { taskId: task.id };
    });

    app.post("/delete", async (req) => {
      const b = DeleteBody.parse(req.body);
      if (b.paths.some(isShareRoot)) throw new AppError("INVALID_REQUEST", "Shared folders can't be deleted here.");
      for (const p of b.paths) await guardTree(s, req, p);
      const vs = await Promise.all(b.paths.map((p) => vaultAt(s, req, p)));
      if (vs.some(Boolean)) {
        const v = vs[0];
        if (!v || vs.some((x) => !x || x.lock.id !== v.lock.id || !x.rel)) throw new AppError("INVALID_REQUEST", "Delete items inside an encrypted folder separately from other items.");
        const blobs = await s.vaults!.remove(dsmOf(req), v.lock, v.fk, vs.map((x) => x!.rel));
        // The items are gone from the index already; DSM removes the encrypted files.
        const dsmTaskId = blobs.length ? await files().deleteStart(dsmOf(req), blobs) : "";
        const task = s.tasks.add({ owner: req.appSession!.id, username: req.appSession!.username, kind: "delete", dsmTaskId, label: `${b.paths.length} item(s)` });
        await op(req, "delete", "(encrypted folder)", b.paths);
        return { taskId: task.id };
      }
      const dsmTaskId = await files().deleteStart(dsmOf(req), b.paths);
      const task = s.tasks.add({ owner: req.appSession!.id, username: req.appSession!.username, kind: "delete", dsmTaskId, label: `${b.paths.length} item(s)`, paths: b.paths });
      await op(req, "delete", `${b.paths.length} item(s) [${b.paths.slice(0, 5).join(", ")}${b.paths.length > 5 ? ", …" : ""}]`, b.paths);
      return { taskId: task.id };
    });

    app.get("/tasks/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      const t = s.tasks.get(id, req.appSession!.id, ["copy", "move", "delete"]);
      if (!t.dsmTaskId) {
        s.tasks.remove(t.id);
        return { kind: t.kind, finished: true, progress: 1 };
      }
      try {
        const st = t.kind === "delete" ? await files().deleteStatus(dsmOf(req), t.dsmTaskId) : await files().copyMoveStatus(dsmOf(req), t.dsmTaskId);
        if (st.finished) {
          s.tasks.remove(t.id);
          // Locks on deleted folders go too, so a new folder with the same name
          // isn't locked, unless the folder is now in the Recycle Bin (TD-034).
          if (t.kind === "delete" && t.paths) await s.locks.forgetUnder(t.username, t.paths, (p) => existsIn(files(), dsmOf(req), recycleCopyOf(p)));
        }
        // `current` is a path the user's own task is touching; safe to show them.
        return { kind: t.kind, finished: st.finished, progress: st.finished ? 1 : st.progress, current: st.current };
      } catch (err) {
        s.tasks.remove(t.id);
        throw err;
      }
    });

    app.post("/tasks/:id/cancel", async (req) => {
      const { id } = IdParam.parse(req.params);
      const t = s.tasks.get(id, req.appSession!.id, ["copy", "move", "delete"]);
      if (t.dsmTaskId) await files().stopTask(dsmOf(req), t.kind === "delete" ? "delete" : "copymove", t.dsmTaskId);
      s.tasks.remove(t.id);
      await op(req, "cancel", t.kind, []);
      return { cancelled: true };
    });

    // --- Search (DSM's own search, run as the user) --------------------------
    app.post("/search", async (req) => {
      const b = SearchBody.parse(req.body);
      await guardPath(s, req, b.path);
      const v = await vaultAt(s, req, b.path);
      if (v) {
        const results = s.vaults!.search(v.lock, v.idx, v.rel, b.query);
        const task = s.tasks.add({ owner: req.appSession!.id, username: req.appSession!.username, kind: "search", dsmTaskId: "", label: "", results });
        return { searchId: task.id };
      }
      const dsmTaskId = await files().searchStart(dsmOf(req), b.path, b.query);
      const task = s.tasks.add({ owner: req.appSession!.id, username: req.appSession!.username, kind: "search", dsmTaskId, label: b.path });
      return { searchId: task.id };
    });

    app.get("/search/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      const q = SearchQuery.parse(req.query);
      const t = s.tasks.get(id, req.appSession!.id, ["search"]);
      if (t.results) {
        const p = await presentItems(s, req, t.results.slice(q.offset, q.offset + q.limit));
        return { finished: true, total: t.results.length, offset: q.offset, items: p.items };
      }
      const l = await files().searchList(dsmOf(req), t.dsmTaskId, q.offset, q.limit);
      // Nothing inside a locked folder, and not the locked folder itself.
      const p = await presentItems(s, req, l.items, { dropRoots: true });
      return { ...l, total: l.total - p.dropped, items: p.items };
    });

    app.delete("/search/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      const t = s.tasks.get(id, req.appSession!.id, ["search"]);
      s.tasks.remove(t.id);
      if (t.dsmTaskId) await files().searchClean(dsmOf(req), t.dsmTaskId);
      return { cleared: true };
    });

    // --- Zip download of folders / several items (DSM builds the zip) -------
    app.get("/archive", async (req, reply) => {
      const { r } = RefsQuery.parse(req.query);
      const paths = r.map((ref) => pathFromRef(s, req, ref));
      if (paths.length > 200) throw new AppError("INVALID_REQUEST", "Too many items for one zip (max 200).");
      for (const p of paths) await guardTree(s, req, p);
      for (const p of paths) {
        if (await vaultAt(s, req, p)) throw new AppError("INVALID_REQUEST", "Zip downloads aren't available inside encrypted folders yet. Download files one at a time.");
      }
      const res = await files().downloadZip(dsmOf(req), paths);
      reply.raw.on("close", () => res.body.destroy());
      const name = paths.length === 1 ? baseName(paths[0]!) : baseName(parentOf(paths[0]!)) || "download";
      reply.header("content-type", "application/zip");
      reply.header("content-disposition", contentDisposition(`${name}.zip`));
      reply.header("x-content-type-options", "nosniff");
      const len = res.headers["content-length"];
      if (len !== undefined) reply.header("content-length", Array.isArray(len) ? len[0] : len);
      req.log.info({ user: req.appSession!.username, op: "archive", count: paths.length }, "zip download");
      return reply.send(res.body);
    });

    // --- Chunked uploads ----------------------------------------------------
    /**
     * What already has each of these names in `dest`, in the order given. A
     * hint only: DSM still refuses to overwrite when the file is saved. `dest`
     * must have been through guardPath.
     */
    const existing = async (req: FastifyRequest, dest: string, v: Awaited<ReturnType<typeof vaultAt>>, names: string[]): Promise<("file" | "folder" | null)[]> => {
      if (v) {
        return names.map((n) => {
          const e = s.vaults!.find(v.idx, v.rel ? `${v.rel}/${n}` : n);
          return e ? (e.dir ? "folder" : "file") : null;
        });
      }
      const found = await files()
        .getInfos(dsmOf(req), names.map((n) => `${dest}/${n}`))
        .catch((e: unknown) => {
          // Not allowed to look: say nothing, and let DSM decide when the file is saved.
          if (e instanceof AppError && (e.code === "FORBIDDEN" || e.code === "NOT_FOUND")) return [];
          throw e;
        });
      // Same view as a listing: a disguised locked folder's real name isn't there.
      const { items } = await presentItems(s, req, found);
      const kinds = new Map(items.map((i) => [i.name.normalize("NFC"), i.isDir ? ("folder" as const) : ("file" as const)]));
      return names.map((n) => kinds.get(n) ?? null);
    };

    app.post("/uploads/check", async (req) => {
      const b = UploadCheck.parse(req.body);
      await guardPath(s, req, b.dest);
      return { existing: await existing(req, b.dest, await vaultAt(s, req, b.dest), b.names) };
    });

    app.post("/uploads", async (req) => {
      const b = UploadCreate.parse(req.body);
      await guardPath(s, req, b.dest);
      const v = await vaultAt(s, req, b.dest);
      if (v && v.rel && !s.vaults!.find(v.idx, v.rel)?.dir) throw new AppError("NOT_FOUND", "That folder doesn't exist.");
      if (!b.overwrite) {
        const [kind] = await existing(req, b.dest, v, [b.name]);
        if (kind === "folder") throw new AppError("EXISTS_FOLDER", "A folder with this name already exists here.");
        if (kind) throw new AppError("EXISTS", "A file with this name already exists here.");
      }
      return s.uploads!.create(req.appSession!.id, req.appSession!.username, b);
    });

    app.put("/uploads/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      const { offset } = ChunkQuery.parse(req.query);
      if (!req.headers["content-type"]?.startsWith("application/octet-stream")) {
        throw new AppError("INVALID_REQUEST", "Upload chunks must be sent as application/octet-stream.");
      }
      const h = ChunkHeaders.parse(req.headers);
      const gzip = h["content-encoding"] === "gzip";
      const wire = Number(req.headers["content-length"]);
      if (!Number.isSafeInteger(wire)) throw new AppError("INVALID_REQUEST", "Content-Length is required.");
      const length = h["x-chunk-length"] ?? (gzip ? NaN : wire);
      if (!Number.isSafeInteger(length)) throw new AppError("INVALID_REQUEST", "X-Chunk-Length is required for compressed chunks.");
      const sha256 = h["x-chunk-sha256"] ? Buffer.from(h["x-chunk-sha256"], "base64") : undefined;
      return s.uploads!.writeChunk(id, req.appSession!.id, { offset, length, sha256, gzip }, req.body as NodeJS.ReadableStream as never);
    });

    app.post("/uploads/:id/complete", async (req) => {
      const { id } = IdParam.parse(req.params);
      const cur = s.uploads!.status(id, req.appSession!.id);
      // Locked since the upload began: without its key an encrypted folder would
      // look like a plain one here, and the file would land on the NAS in the clear.
      await guardPath(s, req, cur.dest);
      const v = await vaultAt(s, req, cur.dest);
      const dsm = dsmOf(req);
      // Into an encrypted folder: encrypt while pushing, then add it to the index.
      const fk = v ? Buffer.from(v.fk) : null;
      const push = v && fk
        ? async (staged: { name: string; size: number; mtime?: number; overwrite: boolean; expectSha256?: string; open: () => import("node:stream").Readable }) => {
            const blob = await s.vaults!.putBlob(dsm, v.lock, fk, staged.size, async () => staged.open());
            const rel = v.rel ? `${v.rel}/${staged.name}` : staged.name;
            try {
              const old = await s.vaults!.addFile(dsm, v.lock, fk, rel, blob, staged.size, staged.mtime, staged.overwrite, staged.expectSha256);
              if (old.length) await files().deleteStart(dsm, old).catch(() => undefined);
            } catch (e) {
              await files().deleteStart(dsm, [`${v.lock.path}/${blob.id}.sfm`]).catch(() => undefined);
              throw e;
            } finally {
              fk.fill(0);
            }
          }
        : undefined;
      const st = s.uploads!.complete(id, req.appSession!.id, dsm, push);
      await op(req, "upload", `${st.dest}/${st.name} (${st.size} bytes)`, [st.dest]);
      return st;
    });

    app.get("/uploads/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      return s.uploads!.status(id, req.appSession!.id);
    });

    app.delete("/uploads/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      await s.uploads!.abort(id, req.appSession!.id);
      return { aborted: true };
    });

    // --- Favourites (bookmarks only; never grant access) --------------------
    app.get("/favourites", async (req) => {
      const rows = await s.db.select().from(favourites).where(eq(favourites.username, userKey(req))).orderBy(favourites.name);
      return { items: (await presentItems(s, req, rows.map((r) => ({ path: r.path, name: r.name, isDir: r.isDir })))).items };
    });

    app.post("/favourites", async (req) => {
      const b = FavBody.parse(req.body);
      await guardPath(s, req, b.path);
      const user = userKey(req);
      const count = (await s.db.select({ p: favourites.path }).from(favourites).where(eq(favourites.username, user))).length;
      if (count >= MAX_FAVOURITES) throw new AppError("CONFLICT", `You can keep up to ${MAX_FAVOURITES} favourites.`);
      await s.db
        .insert(favourites)
        .values({ username: user, path: b.path, name: baseName(b.path), isDir: b.isDir, createdAt: Date.now() })
        .onConflictDoNothing();
      return { ok: true };
    });

    // JSON body, not a query string, so the path stays out of URLs and logs.
    app.post("/favourites/remove", async (req) => {
      const b = FavRemove.parse(req.body);
      await s.db.delete(favourites).where(and(eq(favourites.username, userKey(req)), eq(favourites.path, b.path)));
      return { ok: true };
    });

    // --- Recently opened files (per user, server-side) ------------------------
    // Kept here rather than in browser storage so file names never linger on a
    // shared computer after sign-out. Display only; never used for access.
    app.get("/recents", async (req) => {
      const rows = await s.db.select().from(recents).where(eq(recents.username, userKey(req))).orderBy(desc(recents.openedAt)).limit(MAX_RECENTS);
      const shown = await presentItems(s, req, rows.map((r) => ({ path: r.path, name: r.name, isDir: false, modifiedAt: r.modifiedAt ?? undefined })), { dropRoots: true });
      return { items: shown.items };
    });

    app.post("/recents", async (req) => {
      const b = RecentBody.extend({ modifiedAt: z.number().int().min(0).max(4_102_444_800).optional() }).parse(req.body);
      // Files inside locked folders are never remembered.
      if (await s.locks.inLockedArea(req.appSession!.username, b.path)) return { ok: true };
      const user = userKey(req);
      await s.db
        .insert(recents)
        .values({ username: user, path: b.path, name: baseName(b.path), modifiedAt: b.modifiedAt ?? null, openedAt: Date.now() })
        .onConflictDoUpdate({ target: [recents.username, recents.path], set: { openedAt: Date.now(), modifiedAt: b.modifiedAt ?? null } });
      const keep = await s.db.select({ p: recents.path }).from(recents).where(eq(recents.username, user)).orderBy(desc(recents.openedAt)).limit(MAX_RECENTS);
      await s.db.delete(recents).where(and(eq(recents.username, user), notInArray(recents.path, keep.map((k) => k.p))));
      return { ok: true };
    });

    app.post("/recents/clear", async (req) => {
      await s.db.delete(recents).where(eq(recents.username, userKey(req)));
      return { ok: true };
    });
  };

/** True if `path` exists and this DSM session can see it. */
async function existsIn(fs: FileStation, dsm: DsmSession, path: string): Promise<boolean> {
  const at = path.lastIndexOf("/");
  const parent = path.slice(0, at);
  const name = path.slice(at + 1);
  try {
    for (let offset = 0; ; offset += 1000) {
      const l = await fs.list(dsm, { folderPath: parent, offset, limit: 1000, sortBy: "name", sortDir: "asc" });
      if (l.items.some((i) => i.name.normalize("NFC") === name.normalize("NFC"))) return true;
      if (offset + l.items.length >= l.total || !l.items.length) return false;
    }
  } catch {
    return false;
  }
}
