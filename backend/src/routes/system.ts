import type { FastifyPluginAsync } from "fastify";
import { AppError } from "../errors.js";
import type { Services } from "../app.js";
import { DISCOVERED_APIS, SUPPORTED_VERSIONS } from "../synology/client.js";

export const VERSION = "0.10.0";

/**
 * Diagnostics for the setup and sign-in screens. Never reveals hostnames, IPs,
 * secrets or user data.
 *
 * Once the app is configured, an anonymous caller only learns "configured,
 * and DSM is (not) reachable" — enough for the sign-in screen. Version, DSM
 * API inventory and security settings are shown only while setup is
 * unfinished (nothing to protect yet) or to a signed-in user.
 */
export const systemRoutes =
  (s: Services): FastifyPluginAsync =>
  async (app) => {
    app.get("/status", async (req, reply) => {
      reply.header("cache-control", "no-store");
      const configured = s.config.configIssues.length === 0;
      let full = !configured;
      if (configured && s.sessions) {
        const lookup = await s.sessions.get(req.cookies[s.cookieName]);
        full = lookup.status === "ok" && (!lookup.session.edgeIdentity || lookup.session.edgeIdentity === req.edgeIdentity);
      }
      if (!full) {
        let reachable = false;
        try {
          await s.dsm?.discover();
          reachable = Boolean(s.dsm);
        } catch {
          reachable = false;
        }
        return { limited: true, configured, issues: [], dsm: { reachable } };
      }
      const base = {
        version: VERSION,
        configured: s.config.configIssues.length === 0,
        issues: s.config.configIssues,
        cloudflareAccess: s.config.cfAccessEnabled,
        cookieSecure: s.config.COOKIE_SECURE,
      };
      if (!s.dsm) return { ...base, dsm: { reachable: false, error: "DSM_URL is not configured." } };
      try {
        const map = await s.dsm.discover();
        const apis = DISCOVERED_APIS.map((name) => {
          const e = map[name];
          const sup = SUPPORTED_VERSIONS[name];
          return {
            name,
            available: Boolean(e),
            maxVersion: e?.maxVersion ?? null,
            usedVersion: e && sup ? Math.min(e.maxVersion, sup[1]) : null,
            requiredNow: Boolean(sup),
          };
        });
        const missing = apis.filter((a) => a.requiredNow && !a.available).map((a) => a.name);
        return { ...base, dsm: { reachable: true, apis, missingRequired: missing } };
      } catch (err) {
        const message = err instanceof AppError ? err.message : "Could not reach DSM.";
        return { ...base, dsm: { reachable: false, error: message } };
      }
    });
  };
