import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Services } from "../app.js";
import { AppError } from "../errors.js";
import { DsmPath, FileName } from "../security/paths.js";
import { refFor } from "../security/refs.js";
import { and, eq, inArray } from "drizzle-orm";
import { recents } from "../db/schema.js";
import { isVaultInternal } from "../vault/format.js";
import { atOrUnder, lockedError, norm, type Lock } from "../locks/locks.js";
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
  // Encrypted folders' own files (.sfm-vault, index, <id>.sfm) are never listed.
  const visible = items.filter((i) => !isVaultInternal(i.name) && !inBusy(s, i.path));
  const { items: shown, dropped: d } = await s.locks.present(sess.username, sess.id, visible, opts);
  const dropped = d + (items.length - visible.length);
  return {
    dropped,
    items: shown.map((i) => ("lock" in i && i.lock && (i.lock as { state: string }).state === "locked" ? i : { ...i, ref: refFor(s, req, i.path) })),
  };
}

/** The unlocked encrypted folder that `path` is in, if any (see Vaults.resolve). */
export const vaultAt = (s: Services, req: FastifyRequest, path: string) =>
  s.vaults ? s.vaults.resolve(req.appSession!.username, req.appSession!.id, req.appSession!.dsm, path) : Promise.resolve(null);

/**
 * While a folder is being encrypted or decrypted nobody, on any account or
 * device, may open or change anything in it through this app (TD-027).
 */
const busyError = () => new AppError("BUSY", "This folder is being encrypted or decrypted. It can't be opened or changed until that has finished.");
const busyRoots = (s: Services) => s.vaults?.busyRoots() ?? [];
/** Inside a busy folder (the folder itself can still be shown in its parent). */
export const inBusy = (s: Services, path: string) => busyRoots(s).some((root) => atOrUnder(path, root) && norm(path) !== norm(root));

export const guardPath = async (s: Services, req: FastifyRequest, path: string) => {
  await s.locks.guard(req.appSession!.username, req.appSession!.id, path);
  if (busyRoots(s).some((root) => atOrUnder(path, root))) throw busyError();
};
/** Refuses a path that is, is inside, or contains a busy folder. */
export const guardBusyTree = (s: Services, path: string) => {
  if (busyRoots(s).some((root) => atOrUnder(path, root) || atOrUnder(root, path))) throw busyError();
};
/** Also refuses a parent of a busy folder (zip, copy, move, delete of the whole tree). */
export const guardTree = async (s: Services, req: FastifyRequest, path: string) => {
  await s.locks.guardTree(req.appSession!.username, req.appSession!.id, path);
  if (busyRoots(s).some((root) => atOrUnder(path, root) || atOrUnder(root, path))) throw busyError();
};

export const lockRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", requireSession(s));
    app.addHook("onSend", async (_req, reply, payload) => {
      reply.header("cache-control", "no-store");
      return payload;
    });
    const user = (req: FastifyRequest) => req.appSession!.username;
    const vaultKey = async (req: FastifyRequest, lock: Lock, password: string) => {
      const fk = await s.vaults!.folderKey(req.appSession!.dsm, lock, password);
      if (!fk) throw new AppError("INTERNAL", "The password opens the lock but not the encryption key file. Use the recovery script with the password the folder was encrypted with.");
      return fk;
    };
    const vaultView = async (req: FastifyRequest, lock: Lock) => {
      const fk = s.locks.keyFor(req.appSession!.id, lock.id);
      let state: string | null = null;
      if (lock.vaultId && fk) state = (await s.vaults!.loadIndex(req.appSession!.dsm, lock, fk).catch(() => null))?.state ?? null;
      return { encrypted: Boolean(lock.vaultId), state, job: s.vaults?.job(lock.vaultId) ?? null };
    };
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
        // Encrypted folder: unwrap its key with the same password, kept in memory until locked.
        const fk = lock.vaultId ? await vaultKey(req, lock, b.password) : null;
        s.locks.unlock(req.appSession!.id, id, fk, user(req));
        audit(req, "unlocked");
        return { path: lock.path, ref: refFor(s, req, lock.path), shareRoot: isShareRoot(lock.path) };
      } catch (e) {
        if (e instanceof AppError && e.code === "INVALID_CREDENTIALS") audit(req, "wrong password", "failure");
        throw e;
      }
    });

    app.post("/:id/lock", async (req) => {
      const { id } = IdParam.parse(req.params);
      // "Lock now" locks the folder on every device of this account (TD-034).
      s.locks.lock(req.appSession!.id, id);
      s.locks.lockEverywhere(req.appSession!.username, id);
      return { locked: true };
    });

    /** Called on every page load: a reload locks everything again. */
    app.post("/lock-all", async (req) => {
      s.locks.lockAll(req.appSession!.id);
      // The page was reloaded or everything locked: drop duplicate results, they name files.
      s.duplicates?.dropOwner(req.appSession!.id);
      return { locked: true };
    });

    app.post("/:id/update", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = UpdateBody.parse(req.body);
      const lock = await s.locks.checkPassword(user(req), id, b.password);
      if (lock.vaultId && b.newPassword) {
        // Re-wrap the folder key on the NAS first, so the key file and the lock never disagree.
        const fk = await vaultKey(req, lock, b.password);
        try {
          await s.vaults!.rewrap(req.appSession!.dsm, lock, fk, b.newPassword);
        } finally {
          fk.fill(0);
        }
      }
      if (b.disguise && b.disguise.toLowerCase() === lock.path.slice(lock.path.lastIndexOf("/") + 1).toLowerCase()) {
        throw new AppError("INVALID_REQUEST", "Pick a different name to show while locked, or leave it empty.");
      }
      await s.locks.update(user(req), id, { disguise: b.disguise, ...(b.newPassword ? { password: b.newPassword } : {}) });
      audit(req, b.newPassword ? "password changed" : "updated");
      return { ok: true };
    });

    // --- Encryption (TD-022). Each step re-checks the password. ---------------

    /** Encryption state and any running step, for the lock settings dialog. */
    app.get("/:id/status", async (req) => {
      const { id } = IdParam.parse(req.params);
      const lock = (await s.locks.forUser(user(req))).find((l) => l.id === id);
      if (!lock) throw new AppError("NOT_FOUND", "That lock doesn't exist any more.");
      return vaultView(req, lock);
    });

    /** Step 1, or resume: encrypted copies of every file; originals untouched. */
    app.post("/:id/encrypt", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = PasswordBody.parse(req.body);
      let lock = await s.locks.checkPassword(user(req), id, b.password);
      if (!s.locks.keyFor(req.appSession!.id, id) && !s.locks.isUnlocked(req.appSession!.id, id)) throw lockedError();
      let fk: Buffer;
      if (!lock.vaultId) {
        const v = await s.vaults!.create(req.appSession!.dsm, lock.path, b.password);
        await s.locks.update(user(req), id, { vaultId: v.vaultId });
        lock = { ...lock, vaultId: v.vaultId };
        fk = v.fk;
      } else {
        fk = await vaultKey(req, lock, b.password);
      }
      s.locks.unlock(req.appSession!.id, id, Buffer.from(fk), user(req));
      const job = s.vaults!.encrypt(req.appSession!.dsm, lock, fk);
      fk.fill(0);
      audit(req, "encryption started");
      return { job };
    });

    /** Step 2: verify every copy, then delete the originals. */
    app.post("/:id/finish", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = PasswordBody.parse(req.body);
      const lock = await s.locks.checkPassword(user(req), id, b.password);
      if (!lock.vaultId) throw new AppError("CONFLICT", "Encrypt the folder first.");
      const fk = await vaultKey(req, lock, b.password);
      const job = s.vaults!.finish(req.appSession!.dsm, lock, fk);
      fk.fill(0);
      audit(req, "encryption finishing (originals deleted after verification)");
      return { job };
    });

    /** Undo before step 2: delete the encrypted copies, keep the originals. */
    app.post("/:id/discard", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = PasswordBody.parse(req.body);
      const lock = await s.locks.checkPassword(user(req), id, b.password);
      if (!lock.vaultId) return { ok: true };
      const fk = await vaultKey(req, lock, b.password);
      try {
        await s.vaults!.discard(req.appSession!.dsm, lock, fk);
      } finally {
        fk.fill(0);
      }
      await s.locks.update(user(req), id, { vaultId: null });
      s.locks.unlock(req.appSession!.id, id, null, user(req));
      audit(req, "encryption cancelled");
      return { ok: true };
    });

    /** Back to a normal folder: write decrypted files, then remove the encrypted ones. */
    app.post("/:id/decrypt", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = PasswordBody.parse(req.body);
      const lock = await s.locks.checkPassword(user(req), id, b.password);
      if (!lock.vaultId) throw new AppError("CONFLICT", "This folder isn't encrypted.");
      const fk = await vaultKey(req, lock, b.password);
      const username = user(req);
      const sid = req.appSession!.id;
      const job = s.vaults!.decrypt(req.appSession!.dsm, lock, fk, async () => {
        await s.locks.update(username, id, { vaultId: null });
        s.locks.lock(sid, id);
      });
      fk.fill(0);
      audit(req, "decryption started");
      return { job };
    });

    app.post("/:id/remove", async (req) => {
      const { id } = IdParam.parse(req.params);
      const b = PasswordBody.parse(req.body);
      const lock = await s.locks.checkPassword(user(req), id, b.password);
      if (lock.vaultId) throw new AppError("CONFLICT", "This folder is encrypted. Decrypt it (or cancel the encryption) before removing the lock.");
      await s.locks.remove(user(req), id);
      audit(req, "removed");
      return { ok: true };
    });
  };
