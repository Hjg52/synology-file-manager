import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Services } from "../app.js";
import { AppError } from "../errors.js";
import { trashSettings } from "../db/schema.js";
import { fromRecycle, inRecycle } from "../locks/locks.js";
import { DAY_S, ExpiredFinder, isFatal, parentOf, purge, Restorer, type RestoreResult } from "../ops/trash.js";
import { DsmPath } from "../security/paths.js";
import { safeErr } from "../synology/client.js";
import { requireSession } from "./guard.js";
import { guardTree, vaultAt } from "./locks.js";

/**
 * Recently deleted (TD-041): restore, and an optional timer that empties old
 * items. The app keeps no NAS credentials, so the timer only runs while its
 * owner is signed in: the browser asks once per page load, at most one run a
 * day does anything, and it uses that person's own DSM session.
 */

const Days = z.number().int().min(7, "Choose at least 7 days.").max(365);
const RestoreBody = z.object({ paths: z.array(DsmPath).min(1).max(50, "Too many items at once.") });
const SettingsBody = z.object({ days: Days.nullable() });
const RUN_EVERY_MS = 24 * 3_600_000;
/** One run looks at no more than this; the rest waits for the next day. */
const MAX_ITEMS = 50_000;
const RUN_MAX_MS = 30 * 60_000;
/** The "how much would go now" check answers within a normal request. */
const COUNT_MAX_MS = 20_000;

export const trashRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", requireSession(s));
    app.addHook("onSend", async (_req, reply, payload) => {
      reply.header("cache-control", "no-store");
      return payload;
    });
    const running = new Set<string>();
    const me = (req: FastifyRequest) => req.appSession!.username.toLowerCase();
    const setting = async (user: string) => (await s.db.select().from(trashSettings).where(eq(trashSettings.username, user)))[0] ?? null;
    const audit = (req: FastifyRequest, detail: string) =>
      s.audit.record({ event: "file_op", outcome: "success", username: req.appSession!.username, ip: req.ip, detail });

    /**
     * Anything touching a password-locked folder is left alone, unlocked or
     * not: it isn't listed while locked, so it must not vanish unseen either.
     */
    const touchesLock = async (user: string, path: string) => {
      const from = fromRecycle(path);
      return (await s.locks.inLockedArea(user, path)) || (await s.locks.containsLock(user, from));
    };
    const finder = (req: FastifyRequest, days: number, maxMs: number) =>
      new ExpiredFinder(
        s.files!,
        req.appSession!.dsm,
        Math.floor(Date.now() / 1000) - days * DAY_S,
        (p) => touchesLock(req.appSession!.username, p),
        { items: MAX_ITEMS, until: Date.now() + maxMs },
      );
    const shares = async (req: FastifyRequest) =>
      (await s.files!.listShares(req.appSession!.dsm, { offset: 0, limit: 500, sortBy: "name", sortDir: "asc" })).items.map((i) => i.path);

    app.post("/restore", { bodyLimit: 512 * 1024 }, async (req) => {
      const { paths } = RestoreBody.parse(req.body);
      const results: RestoreResult[] = [];
      const go: string[] = [];
      for (const p of paths) {
        if (!inRecycle(p) || !inRecycle(parentOf(p))) throw new AppError("INVALID_REQUEST", "Only items in Recently deleted can be restored.");
        try {
          await guardTree(s, req, p);
          await guardTree(s, req, fromRecycle(p));
          go.push(p);
        } catch (e) {
          if (isFatal(e)) throw e;
          // Says nothing about which folder, or where.
          const locked = (e as AppError).code === "LOCKED";
          results.push({ path: p, status: "failed", message: locked ? "Unlock your locked folders first, then try again." : (e as AppError).message });
        }
      }
      const restorer = new Restorer(s.files!, req.appSession!.dsm, async (folder) => {
        if (await vaultAt(s, req, folder)) throw new AppError("CONFLICT", "It belongs in an encrypted folder, which can't be restored into.");
      });
      if (go.length) results.push(...(await restorer.restore(go)));
      const done = results.filter((r) => r.status !== "failed").length;
      if (done) audit(req, `restore: ${done} item(s) from Recently deleted`);
      return { results };
    });

    app.get("/settings", async (req) => {
      const row = await setting(me(req));
      return { days: row?.days ?? null };
    });

    app.post("/settings", async (req) => {
      const { days } = SettingsBody.parse(req.body);
      const user = me(req);
      if (days === null) await s.db.delete(trashSettings).where(eq(trashSettings.username, user));
      else {
        // Counts as a run, so the first real one is a day away: time to change your mind.
        const row = { days, lastRunAt: Date.now() };
        await s.db.insert(trashSettings).values({ username: user, ...row }).onConflictDoUpdate({ target: trashSettings.username, set: row });
      }
      audit(req, `recently deleted timer: ${days === null ? "off" : `${days} days`}`);
      return { days };
    });

    /** What a timer of `days` would remove right now. Changes nothing. */
    app.post("/expired", async (req) => {
      const { days } = z.object({ days: Days }).parse(req.body);
      const f = finder(req, days, COUNT_MAX_MS);
      let files = 0;
      let bytes = 0;
      for (const share of await shares(req)) {
        for await (const found of f.inShare(share)) for (const x of found) (files += x.files), (bytes += x.bytes);
        if (f.capped) break;
      }
      return { files, bytes, more: f.capped };
    });

    /** Called once per page load; does nothing unless the timer is on and a day has passed. */
    app.post("/auto", async (req) => {
      const user = me(req);
      const row = await setting(user);
      if (!row || running.has(user) || Date.now() - row.lastRunAt < RUN_EVERY_MS) return { started: false };
      running.add(user);
      await s.db.update(trashSettings).set({ lastRunAt: Date.now() }).where(eq(trashSettings.username, user));
      void (async () => {
        let files = 0;
        try {
          const f = finder(req, row.days, RUN_MAX_MS);
          for (const share of await shares(req)) {
            for await (const found of f.inShare(share)) {
              // Turned off or changed meanwhile: stop at once.
              if ((await setting(user))?.days !== row.days) return;
              // A folder may have been locked since it was looked at.
              const still = [];
              for (const x of found) if (!(await touchesLock(user, x.path))) still.push(x);
              files += await purge(s.files!, req.appSession!.dsm, still);
            }
            if (f.capped) break;
          }
        } catch (err) {
          // Signed out, panic or NAS unreachable: carry on another day.
          req.log.warn({ err: safeErr(err) }, "emptying old deleted items stopped early");
        } finally {
          running.delete(user);
          if (files) audit(req, `recently deleted timer: removed ${files} file(s) older than ${row.days} days`);
        }
      })();
      return { started: true };
    });
  };
