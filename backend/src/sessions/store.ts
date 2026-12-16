import { eq, lt, or, sql } from "drizzle-orm";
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

  async create(input: { username: string; dsm: DsmSession; edgeIdentity?: string | null; userAgent?: string; ip?: string }): Promise<AppSession> {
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
      // Only a coarse device label, and encrypted like the DSM session (TD-034).
      userAgent: input.userAgent ? this.crypto.encrypt(input.userAgent.slice(0, 120)) : null,
      ip: input.ip ?? null,
    };
    await this.db.insert(sessions).values(row);
    return { id, username: row.username, dsm: input.dsm, edgeIdentity: row.edgeIdentity, createdAt: t, lastSeenAt: t, expiresAt: row.expiresAt };
  }

  async get(id: string | undefined): Promise<Lookup> {
    if (!id || id.length > 128) return { status: "missing" };
    const idHash = SessionCrypto.hashId(id);
    const row = await this.db.select().from(sessions).where(eq(sessions.idHash, idHash)).get();
    if (!row) return { status: "missing" };

    const t = this.now();
    const plain = this.crypto.decrypt(row.dsmSessionEnc);
    const dsm = plain ? (JSON.parse(plain) as DsmSession) : null;
    if (!dsm || t >= row.expiresAt || t - row.lastSeenAt >= this.policy.idleMs) {
      await this.db.delete(sessions).where(eq(sessions.idHash, idHash));
      return { status: "expired", dsm, username: row.username };
    }
    if (t - row.lastSeenAt >= TOUCH_INTERVAL_MS) {
      await this.db.update(sessions).set({ lastSeenAt: t }).where(eq(sessions.idHash, idHash));
    }
    return {
      status: "ok",
      session: { id, username: row.username, dsm, edgeIdentity: row.edgeIdentity, createdAt: row.createdAt, lastSeenAt: t, expiresAt: row.expiresAt },
    };
  }

  async destroy(id: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.idHash, SessionCrypto.hashId(id)));
  }

  /**
   * Remove expired rows and return their DSM sessions so the caller can log
   * them out of DSM. Idle expiry is computed from last_seen_at.
   */
  async sweep(): Promise<{ username: string; dsm: DsmSession | null }[]> {
    const t = this.now();
    const idleCutoff = t - this.policy.idleMs;
    const rows = (await this.db.select().from(sessions).where(or(lt(sessions.expiresAt, t + 1), lt(sessions.lastSeenAt, idleCutoff + 1)))).filter((r) => r.expiresAt <= t || r.lastSeenAt <= idleCutoff);
    const out = rows.map((r) => {
      const plain = this.crypto.decrypt(r.dsmSessionEnc);
      return { username: r.username, dsm: plain ? (JSON.parse(plain) as DsmSession) : null };
    });
    for (const r of rows) await this.db.delete(sessions).where(eq(sessions.idHash, r.idHash));
    return out;
  }

  /** Delete every session of this DSM account (case-insensitive); returns their DSM sessions to log out. */
  async destroyAllFor(username: string): Promise<(DsmSession | null)[]> {
    const match = sql`lower(${sessions.username}) = ${username.toLowerCase()}`;
    const rows = await this.db.select().from(sessions).where(match);
    await this.db.delete(sessions).where(match);
    return rows.map((r) => {
      const plain = this.crypto.decrypt(r.dsmSessionEnc);
      return plain ? (JSON.parse(plain) as DsmSession) : null;
    });
  }

  /** This account's live sessions, for the "Signed-in devices" list (TD-034). */
  async listFor(username: string, currentId: string): Promise<{ ref: string; device: string | null; createdAt: number; lastSeenAt: number; current: boolean }[]> {
    const t = this.now();
    const rows = await this.db.select().from(sessions).where(sql`lower(${sessions.username}) = ${username.toLowerCase()}`);
    const cur = SessionCrypto.hashId(currentId);
    return rows
      .filter((r) => r.expiresAt > t && t - r.lastSeenAt < this.policy.idleMs)
      .map((r) => ({ ref: r.idHash, device: r.userAgent ? this.crypto.decrypt(r.userAgent) : null, createdAt: r.createdAt, lastSeenAt: r.lastSeenAt, current: r.idHash === cur }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  /** Ends one of this account's sessions by its stored hash; returns its DSM session to log out. */
  async destroyByRef(username: string, ref: string): Promise<{ found: boolean; dsm: DsmSession | null }> {
    const [row] = await this.db.select().from(sessions).where(eq(sessions.idHash, ref));
    if (!row || row.username.toLowerCase() !== username.toLowerCase()) return { found: false, dsm: null };
    await this.db.delete(sessions).where(eq(sessions.idHash, ref));
    const plain = this.crypto.decrypt(row.dsmSessionEnc);
    return { found: true, dsm: plain ? (JSON.parse(plain) as DsmSession) : null };
  }

  async count(): Promise<number> {
    return (await this.db.select({ id: sessions.idHash }).from(sessions)).length;
  }
}
