import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Services } from "../app.js";
import { DsmPath } from "../security/paths.js";
import { requireSession } from "./guard.js";
import { guardPath, presentItems, vaultAt } from "./locks.js";

/**
 * Storage dashboard: free space per volume, folder sizes measured on demand
 * (DSM's DirSize), and the biggest files (DSM's Search with a size filter).
 * Everything runs with the caller's own DSM session, so it only covers what
 * DSM lets them see. Measuring is started by the user, one folder at a time:
 * DirSize walks the disk, which is slow on a DS223.
 */

const IdParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/, "Invalid id.") });
const MeasureBody = z.object({ path: DsmPath });
const BigBody = z.object({ path: DsmPath, minMb: z.number().int().min(1).max(1_000_000).default(100) });
const BIG_LIMIT = 50;

export const storageRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", requireSession(s));
    app.addHook("onSend", async (_req, reply, payload) => {
      reply.header("cache-control", "no-store");
      return payload;
    });
    const dsmOf = (req: FastifyRequest) => req.appSession!.dsm;
    const files = () => s.files!;

    // Shares on the same volume report the same numbers; group them so each
    // volume shows once.
    app.get("/volumes", async (req) => {
      const shares = await files().shareSpace(dsmOf(req));
      const vols = new Map<string, { shares: string[]; free: number; total: number; readonly: boolean }>();
      for (const sh of shares) {
        if (!sh.total) continue;
        const key = `${sh.total}:${sh.free}`;
        const v = vols.get(key) ?? { shares: [], free: sh.free, total: sh.total, readonly: sh.readonly };
        v.shares.push(sh.name);
        vols.set(key, v);
      }
      return { volumes: [...vols.values()].sort((a, b) => b.total - a.total) };
    });

    app.post("/measure", async (req) => {
      const b = MeasureBody.parse(req.body);
      await guardPath(s, req, b.path);
      const v = await vaultAt(s, req, b.path);
      if (v) {
        // Inside an encrypted folder the index knows every size.
        const under = v.idx.entries.filter((e) => v.rel === "" || e.path === v.rel || e.path.startsWith(v.rel + "/"));
        const filesIn = under.filter((e) => !e.dir);
        const result = { finished: true, size: filesIn.reduce((n, e) => n + (e.size ?? 0), 0), files: filesIn.length, dirs: under.length - filesIn.length };
        const task = s.tasks.add({ owner: req.appSession!.id, username: req.appSession!.username, kind: "dirsize", dsmTaskId: "", label: JSON.stringify(result) });
        return { id: task.id };
      }
      const dsmTaskId = await files().dirSizeStart(dsmOf(req), b.path);
      const task = s.tasks.add({ owner: req.appSession!.id, username: req.appSession!.username, kind: "dirsize", dsmTaskId, label: "" });
      return { id: task.id };
    });

    app.get("/measure/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      const t = s.tasks.get(id, req.appSession!.id, ["dirsize"]);
      if (!t.dsmTaskId) {
        s.tasks.remove(t.id);
        return JSON.parse(t.label) as { finished: boolean; size: number; files: number; dirs: number };
      }
      const st = await files().dirSizeStatus(dsmOf(req), t.dsmTaskId);
      if (st.finished) {
        s.tasks.remove(t.id);
        void files().dirSizeStop(dsmOf(req), t.dsmTaskId);
      }
      return st;
    });

    app.post("/measure/:id/cancel", async (req) => {
      const { id } = IdParam.parse(req.params);
      const t = s.tasks.get(id, req.appSession!.id, ["dirsize"]);
      s.tasks.remove(t.id);
      if (t.dsmTaskId) await files().dirSizeStop(dsmOf(req), t.dsmTaskId);
      return { ok: true };
    });

    app.post("/big", async (req) => {
      const b = BigBody.parse(req.body);
      await guardPath(s, req, b.path);
      // DSM can't see inside an encrypted folder (its files have random names).
      if (await vaultAt(s, req, b.path)) return { id: null };
      const dsmTaskId = await files().bigFilesStart(dsmOf(req), b.path, b.minMb * 1024 * 1024);
      const task = s.tasks.add({ owner: req.appSession!.id, username: req.appSession!.username, kind: "bigfiles", dsmTaskId, label: "" });
      return { id: task.id };
    });

    app.get("/big/:id", async (req) => {
      const { id } = IdParam.parse(req.params);
      const t = s.tasks.get(id, req.appSession!.id, ["bigfiles"]);
      const l = await files().searchList(dsmOf(req), t.dsmTaskId, 0, BIG_LIMIT * 2, { by: "size", dir: "desc" });
      // Nothing inside a locked folder, no encrypted-folder internals.
      const p = await presentItems(s, req, l.items, { dropRoots: true });
      const items = p.items
        .filter((i): i is Extract<typeof i, { size?: number }> => !i.isDir && !("lock" in i && i.lock))
        .sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
        .slice(0, BIG_LIMIT);
      if (l.finished) {
        s.tasks.remove(t.id);
        void files().searchClean(dsmOf(req), t.dsmTaskId);
      }
      return { finished: l.finished, items };
    });
  };
