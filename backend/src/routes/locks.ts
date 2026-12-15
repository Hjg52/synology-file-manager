import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Services } from "../app.js";
import { AppError } from "../errors.js";
import { DsmPath, FileName } from "../security/paths.js";
import { refFor } from "../security/refs.js";
import { and, eq, inArray } from "drizzle-orm";
import { recents } from "../db/schema.js";
import { atOrUnder } from "../locks/locks.js";
import { requireSession } from "./guard.js";

/**
 * Password-locked folders (see locks/locks.ts and TD-019). All POST, so the
 * session CSRF token is required and nothing lands in a URL.
 */

const Password = z.string().min(4, "Use at least 4 characters.").max(256, "That password is too long.");
const Disguise = z.union([FileName, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));
const CreateBody = z.object({ path: DsmPath, password: Password, disguise: Disguise });
const PasswordBody = z.object({ password: z.string().min(1, "Enter the password.").max(256) });
const UpdateBody = z.object({ password: z.string().min(1, "Enter the current password.").max(256), newPassword: Password.optional(), disguise: Disguise });
const IdParam = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/, "Invalid id.") });

const isShareRoot = (p: string) => p.split("/").length === 2;

/**
 * Prepares items for the browser: applies folder locks (disguises locked
 * folders, drops anything inside them) and adds a session-bound ref to every
 * item that has a real path.
 */
export async function presentItems<T extends { path: string; name: string; isDir: boolean }>(
  s: Services,
  req: FastifyRequest,
  items: T[],
  opts: { dropRoots?: boolean } = {},
) {
  const sess = req.appSession!;
  const { items: shown, dropped } = await s.locks.present(sess.username, sess.id, items, opts);
  return {
    dropped,
    items: shown.map((i) => ("lock" in i && i.lock && (i.lock as { state: string }).state === "locked" ? i : { ...i, ref: refFor(s, req, i.path) })),
  };
}

export const guardPath = (s: Services, req: FastifyRequest, path: string) => s.locks.guard(req.appSession!.username, req.appSession!.id, path);
export const guardTree = (s: Services, req: FastifyRequest, path: string) => s.locks.guardTree(req.appSession!.username, req.appSession!.id, path);

export const lockRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", requireSession(s));
    app.addHook("onSend", async (_req, reply, payload) => {
      reply.header("cache-control", "no-store");
      return payload;
    });
    const user = (req: FastifyRequest) => req.appSession!.username;
    const audit = (req: FastifyRequest, event: string, outcome: "success" | "failure" = "success") =>
      // Never the path or the disguise: the audit log must not undo the disguise.
      s.audit.record({ event: "file_op", outcome, username: user(req), ip: req.ip, detail: `folder lock: ${event}` });

    /** Lock a folder. It shows as locked straight away. */
    app.post("/", async (req) => {
      const b = CreateBody.parse(req.body);
      await guardPath(s, req, b.path);
      // Must be a folder this user can open in DSM (checked with their session).
      await s.files!.list(req.appSession!.dsm, { folderPath: b.path, offset: 0, limit: 1, sortBy: "name", sortDir: "asc" });
      if (b.disguise && b.disguise.toLowerCase() === b.path.slice(b.path.lastIndexOf("/") + 1).toLowerCase()) {
        throw new AppError("INVALID_REQUEST", "Pick a different name to show while locked, or leave it empty.");
      }
      const lock = await s.locks.create(user(req), b.path, b.password, b.disguise);
      // Forget recently opened files inside it, so their names stop being kept.
      const me = user(req).toLowerCase();
      const gone = (await s.db.select({ p: recents.path }).from(recents).where(eq(recents.username, me))).map((r) => r.p).filter((p) => atOrUnder(p, b.path));
      if (gone.length) await s.db.delete(recents).where(and(eq(recents.username, me), inArray(recents.path, gone)));
      audit(req, "created");
      return { id: lock.id };
    });

    /** Unlock until the page is reloaded. Returns the real path to open. */
    app.post("/:id/unlock", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = PasswordBody.parse(req.body);
      try {
        const lock = await s.locks.checkPassword(user(req), id, b.password);
        // An outer lock still applies: unlock that one first.
        await guardPath(s, req, lock.path.slice(0, lock.path.lastIndexOf("/")) || "/");
        s.locks.unlock(req.appSession!.id, id);
        audit(req, "unlocked");
        return { path: lock.path, ref: refFor(s, req, lock.path), shareRoot: isShareRoot(lock.path) };
      } catch (e) {
        if (e instanceof AppError && e.code === "INVALID_CREDENTIALS") audit(req, "wrong password", "failure");
        throw e;
      }
    });

    app.post("/:id/lock", async (req) => {
      const { id } = IdParam.parse(req.params);
      s.locks.lock(req.appSession!.id, id);
      return { locked: true };
    });

    /** Called on every page load: a reload locks everything again. */
    app.post("/lock-all", async (req) => {
      s.locks.lockAll(req.appSession!.id);
      return { locked: true };
    });

    app.post("/:id/update", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = UpdateBody.parse(req.body);
      const lock = await s.locks.checkPassword(user(req), id, b.password);
      if (b.disguise && b.disguise.toLowerCase() === lock.path.slice(lock.path.lastIndexOf("/") + 1).toLowerCase()) {
        throw new AppError("INVALID_REQUEST", "Pick a different name to show while locked, or leave it empty.");
      }
      await s.locks.update(user(req), id, { disguise: b.disguise, ...(b.newPassword ? { password: b.newPassword } : {}) });
      audit(req, b.newPassword ? "password changed" : "updated");
      return { ok: true };
    });

    app.post("/:id/remove", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = PasswordBody.parse(req.body);
      await s.locks.checkPassword(user(req), id, b.password);
      await s.locks.remove(user(req), id);
      audit(req, "removed");
      return { ok: true };
    });
  };
