import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { Services } from "../app.js";
import { AppError } from "../errors.js";
import { validateDsmPath } from "./paths.js";

/**
 * Session-bound path references ("refs") for URLs. See SessionCrypto.sealPath.
 *
 * GET URLs (downloads, media, thumbnails, zips) carry a ref instead of a NAS
 * path; JSON request bodies may still carry paths because bodies are not
 * logged or kept in history. A ref only opens under the session that made it.
 */

const RefString = z.string().min(1, "Missing file reference.").max(12_000, "File reference is too long.");
export const RefQuery = z.object({ r: RefString });
export const RefsQuery = z.object({ r: z.union([RefString, z.array(RefString)]).transform((v) => (Array.isArray(v) ? v : [v])) });

export function refFor(s: Services, req: FastifyRequest, path: string): string {
  return s.crypto!.sealPath(req.appSession!.id, path);
}

/** Opens a ref from the caller's session and re-validates the path inside it. */
export function pathFromRef(s: Services, req: FastifyRequest, ref: string): string {
  const path = s.crypto!.openPath(req.appSession!.id, ref);
  const v = path === null ? null : validateDsmPath(path);
  if (!v || !v.ok) throw new AppError("INVALID_REQUEST", "This link has expired. Reload the page and try again.");
  return v.path;
}

/** Adds a `ref` to every item that has a path, for the browser to use in URLs. */
export function withRefs<T extends { path: string }>(s: Services, req: FastifyRequest, items: T[]): (T & { ref: string })[] {
  return items.map((i) => ({ ...i, ref: refFor(s, req, i.path) }));
}
