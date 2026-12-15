import { lt } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "./db/client.js";
import { auditEvents } from "./db/schema.js";

export type AuditEvent =
  | "login"
  | "logout"
  | "session_expired"
  | "access_denied"
  | "csrf_rejected"
  | "edge_identity_mismatch"
  | "rate_limited"
  | "file_op";

/**
 * Security audit trail. Callers must never pass credentials, session ids or
 * tokens in `detail`.
 */
export class Audit {
  constructor(
    private readonly db: Db,
    private readonly log: Logger,
  ) {}

  record(e: { event: AuditEvent; outcome: "success" | "failure"; username?: string | null; ip?: string | null; detail?: string }): void {
    this.db
      .insert(auditEvents)
      .values({ at: Date.now(), event: e.event, outcome: e.outcome, username: e.username ?? null, ip: e.ip ?? null, detail: e.detail?.slice(0, 500) ?? null })
      .then(undefined, (err: unknown) => this.log.error({ err }, "failed to write audit event"));
    this.log.info({ audit: e.event, outcome: e.outcome, user: e.username, ip: e.ip, detail: e.detail }, "audit");
  }

  async prune(olderThanDays = 90): Promise<void> {
    await this.db.delete(auditEvents).where(lt(auditEvents.at, Date.now() - olderThanDays * 86_400_000));
  }
}
