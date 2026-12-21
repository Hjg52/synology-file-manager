import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Services } from "../app.js";
import { AppError } from "../errors.js";
import { atOrUnder, inRecycle } from "../locks/locks.js";
import type { Visible } from "../ops/duplicates.js";
import { baseName, DsmPath } from "../security/paths.js";
import { refFor } from "../security/refs.js";
import { isVaultInternal } from "../vault/format.js";
import { requireSession } from "./guard.js";
import { guardPath, inBusy } from "./locks.js";

/** Duplicate finder (see ops/duplicates.ts and TD-040). Nothing here changes a file. */

const IdParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/, "Invalid id.") });
const StartBody = z.object({ path: DsmPath });
const PageQuery = z.object({ offset: z.coerce.number().int().min(0).max(1_000_000).default(0), limit: z.coerce.number().int().min(1).max(100).default(30) });
const CheckBody = z.object({ paths: z.array(DsmPath).min(1, "Choose at least one file.").max(500, "Too many files at once (max 500).") });

/** DSM's own folders inside a shared folder (snapshots, thumbnails). */
const SYSTEM_DIR = /\/(#snapshot|@eadir)(\/|$)/i;

export const duplicateRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", requireSession(s));
    app.addHook("onSend", async (_req, reply, payload) => {
      reply.header("cache-control", "no-store");
      return payload;
    });
    const scans = () => s.duplicates!;

    /**
     * What a check may look at and show. Evaluated again on every step and
     * every read, because folders can be locked or encrypted meanwhile.
     * Encrypted folders are left out even when unlocked: the NAS only has
     * their encrypted files, which never match anything.
     */
    const visibleTo = (username: string, sessionId: string) => async (): Promise<Visible> => {
      const hidden = [...(await s.locks.closed(username, sessionId)), ...(await s.locks.forUser(username)).filter((l) => l.vaultId)].map((l) => l.path);
      return (p) => !inRecycle(p) && !SYSTEM_DIR.test(p) && !isVaultInternal(baseName(p)) && !inBusy(s, p) && !hidden.some((h) => atOrUnder(p, h));
    };

    app.post("/", async (req) => {
      const b = StartBody.parse(req.body);
      await guardPath(s, req, b.path);
      const { id: owner, username, dsm } = req.appSession!;
      const visible = visibleTo(username, owner);
      // Locked folders were refused above; what is left is worth explaining.
      if (!(await visible())(b.path)) throw new AppError("INVALID_REQUEST", "Encrypted folders and the Recycle Bin can't be checked for duplicates.");
      return { id: scans().start({ owner, username, dsm }, b.path, visible) };
    });

    app.get("/:id", async (req) => scans().status(IdParam.parse(req.params).id, req.appSession!.id));

    app.get("/:id/groups", async (req) => {
      const q = PageQuery.parse(req.query);
      const r = await scans().groups(IdParam.parse(req.params).id, req.appSession!.id, q.offset, q.limit);
      return { next: r.next, groups: r.groups.map((g) => ({ id: g.id, files: g.files.map((f) => present(req, f)) })) };
    });

    /** Before deleting: are these still duplicates, and does a copy of each stay? */
    app.post("/:id/check", { bodyLimit: 4 * 1024 * 1024 }, async (req) => {
      await scans().check(IdParam.parse(req.params).id, req.appSession!.id, CheckBody.parse(req.body).paths);
      return { ok: true };
    });

    app.post("/:id/stop", async (req) => {
      scans().stop(IdParam.parse(req.params).id, req.appSession!.id);
      return { ok: true };
    });

    const present = (req: FastifyRequest, f: { path: string; size: number; modifiedAt?: number }) => ({ ...f, name: baseName(f.path), isDir: false, ref: refFor(s, req, f.path) });
  };
