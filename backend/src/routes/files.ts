import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Services } from "../app.js";
import { baseName, contentDisposition, DsmPath } from "../security/paths.js";
import { requireSession } from "./guard.js";

const Paging = {
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  sortBy: z.enum(["name", "size", "mtime", "type"]).default("name"),
  sortDir: z.enum(["asc", "desc"]).default("asc"),
};
const SharesQuery = z.object(Paging);
const ListQuery = z.object({ path: DsmPath, ...Paging });
const DownloadQuery = z.object({ path: DsmPath });

/** Headers we pass through from DSM on downloads. Everything else is dropped. */
const PASS_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

export const fileRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", requireSession(s));
    app.addHook("onSend", async (_req, reply, payload) => {
      if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
      return payload;
    });

    app.get("/info", async (req) => {
      const info = await s.files!.info(req.appSession!.dsm);
      return { username: req.appSession!.username, hostname: info.hostname, supportSharing: info.supportSharing };
    });

    app.get("/shares", async (req) => {
      const q = SharesQuery.parse(req.query);
      return s.files!.listShares(req.appSession!.dsm, q);
    });

    app.get("/list", async (req) => {
      const q = ListQuery.parse(req.query);
      return s.files!.list(req.appSession!.dsm, { folderPath: q.path, offset: q.offset, limit: q.limit, sortBy: q.sortBy, sortDir: q.sortDir });
    });

    app.get("/download", async (req, reply) => {
      const q = DownloadQuery.parse(req.query);
      const range = typeof req.headers.range === "string" && /^bytes=\d*-\d*$/.test(req.headers.range) ? req.headers.range : undefined;
      const res = await s.files!.download(req.appSession!.dsm, q.path, range);
      reply.status(res.statusCode === 206 ? 206 : 200);
      for (const h of PASS_HEADERS) {
        const v = res.headers[h];
        if (v !== undefined) reply.header(h, Array.isArray(v) ? v[0] : v);
      }
      if (!reply.hasHeader("content-type")) reply.header("content-type", "application/octet-stream");
      // Always force a download: never let NAS content render as HTML on our origin.
      reply.header("content-disposition", contentDisposition(baseName(q.path)));
      reply.header("x-content-type-options", "nosniff");
      req.log.info({ user: req.appSession!.username, op: "download" }, "file download");
      return reply.send(res.body);
    });
  };
