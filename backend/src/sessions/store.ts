import { eq, lt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { sessions } from "../db/schema.js";
import type { DsmSession } from "../synology/client.js";
import { SessionCrypto } from "./crypto.js";

export interface AppSession {
  /** Raw cookie value. Only held in memory for the current request. */
  id: string;
  username: string;
  dsm: DsmSession;
  edgeIdentity: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

export interface SessionPolicy {
  idleMs: number;
  absoluteMs: number;
}

export type Lookup =
  | { status: "ok"; session: AppSession }
  | { status: "missing" }
  | { status: "expired"; dsm: DsmSession | null; username: string };

/** Minimum gap between last-seen writes, to avoid a DB write on every request. */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * Server-side session store. The browser only ever holds an opaque random id
 * in an HttpOnly cookie; the DSM sid and SynoToken stay here, encrypted.
 */
export class SessionStore {
  constructor(
    private readonly db: Db,
    private readonly crypto: SessionCrypto,
    private readonly policy: SessionPolicy,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: { username: string; dsm: DsmSession; edgeIdentity?: string | null; userAgent?: string; ip?: string }): AppSession {
    const id = SessionCrypto.newId();
    const t = this.now();
    const row = {
      idHash: SessionCrypto.hashId(id),
      username: input.username,
      dsmSessionEnc: this.crypto.encrypt(JSON.stringify(input.dsm)),
      edgeIdentity: input.edgeIdentity ?? null,
      createdAt: t,
      lastSeenAt: t,
      expiresAt: t + this.policy.absoluteMs,
      userAgent: input.userAgent?.slice(0, 300) ?? null,
      ip: input.ip ?? null,
    };
    this.db.insert(sessions).values(row).run();
    return { id, username: row.username, dsm: input.dsm, edgeIdentity: row.edgeIdentity, createdAt: t, lastSeenAt: t, expiresAt: row.expiresAt };
  }

  get(id: string | undefined): Lookup {
    if (!id || id.length > 128) return { status: "missing" };
    const idHash = SessionCrypto.hashId(id);
    const row = this.db.select().from(sessions).where(eq(sessions.idHash, idHash)).get();
    if (!row) return { status: "missing" };

    const t = this.now();
    const plain = this.crypto.decrypt(row.dsmSessionEnc);
    const dsm = plain ? (JSON.parse(plain) as DsmSession) : null;
    if (!dsm || t >= row.expiresAt || t - row.lastSeenAt >= this.policy.idleMs) {
      this.db.delete(sessions).where(eq(sessions.idHash, idHash)).run();
      return { status: "expired", dsm, username: row.username };
    }
    if (t - row.lastSeenAt >= TOUCH_INTERVAL_MS) {
      this.db.update(sessions).set({ lastSeenAt: t }).where(eq(sessions.idHash, idHash)).run();
    }
    return {
      status: "ok",
      session: { id, username: row.username, dsm, edgeIdentity: row.edgeIdentity, createdAt: row.createdAt, lastSeenAt: t, expiresAt: row.expiresAt },
    };
  }

  destroy(id: string): void {
    this.db.delete(sessions).where(eq(sessions.idHash, SessionCrypto.hashId(id))).run();
  }

  /**
   * Remove expired rows and return their DSM sessions so the caller can log
   * them out of DSM. Idle expiry is computed from last_seen_at.
   */
  sweep(): { username: string; dsm: DsmSession | null }[] {
    const t = this.now();
    const idleCutoff = t - this.policy.idleMs;
    const rows = this.db.select().from(sessions).all().filter((r) => r.expiresAt <= t || r.lastSeenAt <= idleCutoff);
    const out = rows.map((r) => {
      const plain = this.crypto.decrypt(r.dsmSessionEnc);
      return { username: r.username, dsm: plain ? (JSON.parse(plain) as DsmSession) : null };
    });
    for (const r of rows) this.db.delete(sessions).where(eq(sessions.idHash, r.idHash)).run();
    // Defensive: also drop anything past its absolute expiry (cheap indexed delete).
    this.db.delete(sessions).where(lt(sessions.expiresAt, t)).run();
    return out;
  }

  count(): number {
    return this.db.select().from(sessions).all().length;
  }
}
