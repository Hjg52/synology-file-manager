import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../errors.js";
import { clearSessionCookie, type Services } from "../app.js";

/**
 * preHandler that loads the caller's app session (and with it, their own DSM
 * session). Any route that touches the NAS must use this.
 */
export function requireSession(s: Services) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!s.sessions || !s.dsm || !s.crypto) {
      throw new AppError("NOT_CONFIGURED", "The app is not configured yet.");
    }
    const id = req.cookies[s.cookieName];
    const lookup = await s.sessions.get(id);
    if (lookup.status === "missing") {
      throw new AppError("UNAUTHENTICATED", "Please sign in.");
    }
    if (lookup.status === "expired") {
      if (lookup.dsm) void s.dsm.logout(lookup.dsm);
      clearSessionCookie(reply, s.cookieName, s.config.COOKIE_SECURE);
      s.audit.record({ event: "session_expired", outcome: "success", username: lookup.username, ip: req.ip, detail: "idle or absolute timeout" });
      throw new AppError("SESSION_EXPIRED", "Your session has expired. Please sign in again.");
    }
    const session = lookup.session;
    // If Cloudflare Access is on, the Access identity must not change under an
    // existing session (e.g. a cookie replayed from another Access user).
    if (session.edgeIdentity && req.edgeIdentity !== session.edgeIdentity) {
      await s.sessions.destroy(session.id);
      void s.dsm.logout(session.dsm, { force: true });
      clearSessionCookie(reply, s.cookieName, s.config.COOKIE_SECURE);
      s.audit.record({ event: "edge_identity_mismatch", outcome: "failure", username: session.username, ip: req.ip });
      throw new AppError("UNAUTHENTICATED", "Please sign in again.");
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const token = req.headers["x-csrf-token"];
      if (typeof token !== "string" || !s.crypto.verifyCsrf(session.id, token)) {
        s.audit.record({ event: "csrf_rejected", outcome: "failure", username: session.username, ip: req.ip, detail: "bad session token" });
        throw new AppError("CSRF_FAILED", "Invalid CSRF token. Reload the page and try again.");
      }
    }
    req.appSession = session;
  };
}
