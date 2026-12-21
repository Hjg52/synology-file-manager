import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { folderLocks } from "../db/schema.js";
import { AppError } from "../errors.js";
import { LoginThrottle } from "../security/throttle.js";
import { Semaphore } from "../security/media.js";

/**
 * Password-locked folders (TD-019).
 *
 * A lock is a per-user privacy screen inside this app: while a folder is
 * locked, this app shows it under a disguise name (or its real name with a
 * padlock), never sends its real name or path to the browser, and refuses
 * every request that would read, list, search, zip, copy or move anything in
 * it. Unlocking is remembered only in memory, per app session, until the page
 * is reloaded (the browser calls `lockAll` on every page load), "Lock" is
 * pressed, the session ends or the server restarts.
 *
 * It is not a permission: DSM still decides who may read the folder, and the
 * folder is unchanged on the NAS (File Station, SMB etc. show it as usual).
 */

/** At most two hashes at once, so parallel requests can't exhaust a 2 GB NAS's memory. */
const hashGate = new Semaphore(2);
const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  hashGate.run(() => new Promise<Buffer>((res, rej) => scryptCb(pw, salt, len, opts, (e, k) => (e ? rej(e) : res(k)))));

/** 32 MiB of memory per hash: slow to brute-force, still ~0.3 s on a DS223. */
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MAX_LOCKS_PER_USER = 100;

export interface Lock {
  id: string;
  path: string;
  /** Name shown while locked; null shows the real name with a padlock. */
  disguise: string | null;
  pwHash: string;
  /** Set when the folder is an encrypted vault. */
  vaultId: string | null;
}

export type LockState = "locked" | "unlocked";

/** Compare paths the way DSM might resolve them: fail closed on case/Unicode variants. */
export const norm = (p: string) => p.normalize("NFC").toLowerCase();
export const atOrUnder = (p: string, root: string) => {
  const a = norm(p);
  const r = norm(root);
  return a === r || a.startsWith(r + "/");
};

/**
 * DSM's Recycle Bin keeps a deleted item's folder layout under the shared
 * folder's "#recycle" ("/docs/secret/a.txt" -> "/docs/#recycle/secret/a.txt").
 * Locks are checked against where an item came from, so deleting a file out of
 * a locked folder can't make its name readable in Recently deleted (TD-034).
 */
export const RECYCLE = "#recycle";
export const fromRecycle = (p: string) => p.replace(/^(\/[^/]+)\/#recycle(?=\/|$)/i, "$1");
export const inRecycle = (p: string) => fromRecycle(p) !== p;
/** "/docs/secret" -> "/docs/#recycle/secret" */
export const recycleCopyOf = (p: string) => p.replace(/^(\/[^/]+)(?=\/)/, `$1/${RECYCLE}`);

/** Loads the folder-lock key, creating it (mode 600) on first use. */
export function loadLockKey(file: string): Buffer {
  if (existsSync(file)) {
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
    if (key.length !== 32) throw new Error(`Folder-lock key file ${file} is not a 32-byte base64 key.`);
    return key;
  }
  mkdirSync(dirname(file), { recursive: true });
  const key = randomBytes(32);
  writeFileSync(file, key.toString("base64") + "\n", { mode: 0o600, flag: "wx" });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
  return key;
}

export class FolderLocks {
  /**
   * sessionId -> lock id -> folder key (encrypted folders) or null. Memory
   * only, by design; keys are zeroed when locked again.
   */
  private readonly unlocked = new Map<string, Map<string, Buffer | null>>();
  private readonly owners = new Map<string, string>();
  private readonly cache = new Map<string, Lock[]>();
  readonly throttle: LoginThrottle;

  constructor(
    private readonly db: Db,
    private readonly key: Buffer,
    now: () => number = Date.now,
  ) {
    // 5 wrong passwords per account, then 15 minutes' wait.
    this.throttle = new LoginThrottle(5, 15 * 60_000, undefined, now);
  }

  // --- Storage -----------------------------------------------------------------

  private seal(plain: string, aad: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(aad, "utf8"));
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return ["v1", iv.toString("base64url"), ct.toString("base64url"), c.getAuthTag().toString("base64url")].join(".");
  }

  private open(value: string, aad: string): string {
    const [v, iv, ct, tag] = value.split(".");
    if (v !== "v1" || !iv || !ct || !tag) throw new Error("bad format");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
  }

  /**
   * The user's locks, decrypted. If any lock can't be read (key file lost or
   * replaced) we fail closed: nothing is listed until the key is restored or
   * the locks are reset (docs/CONFIGURATION.md), so a lost key never quietly
   * reveals a locked folder.
   */
  async forUser(username: string): Promise<Lock[]> {
    const user = username.toLowerCase();
    const hit = this.cache.get(user);
    if (hit) return hit;
    const rows = await this.db.select().from(folderLocks).where(eq(folderLocks.username, user));
    let locks: Lock[];
    try {
      locks = rows.map((r) => ({
        id: r.id,
        path: this.open(r.pathEnc, `path:${user}:${r.id}`),
        disguise: r.disguiseEnc ? this.open(r.disguiseEnc, `disguise:${user}:${r.id}`) : null,
        pwHash: r.pwHash,
        vaultId: r.vaultId ?? null,
      }));
    } catch {
      throw new AppError(
        "INTERNAL",
        "Your folder locks can't be read on this server (the folder-lock key is missing or has changed). Nothing is shown until it is restored. See CONFIGURATION.md, “Folder locks”.",
      );
    }
    this.cache.set(user, locks);
    return locks;
  }

  private async byId(username: string, id: string): Promise<Lock> {
    const l = (await this.forUser(username)).find((x) => x.id === id);
    if (!l) throw new AppError("NOT_FOUND", "That lock doesn't exist any more. Reload the page.");
    return l;
  }

  static async hash(password: string): Promise<string> {
    const salt = randomBytes(16);
    const k = await scrypt(password, salt, 32, SCRYPT);
    return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), k.toString("base64url")].join("$");
  }

  static async verifyHash(password: string, stored: string): Promise<boolean> {
    const [alg, N, r, p, salt, hash] = stored.split("$");
    if (alg !== "scrypt" || !salt || !hash) return false;
    const want = Buffer.from(hash, "base64url");
    const got = await scrypt(password, Buffer.from(salt, "base64url"), want.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
    return got.length === want.length && timingSafeEqual(got, want);
  }

  /** Checks a lock password with the per-account throttle. */
  async checkPassword(username: string, id: string, password: string): Promise<Lock> {
    const wait = this.throttle.retryAfter(username);
    if (wait > 0) throw new AppError("TOO_MANY_ATTEMPTS", `Too many wrong passwords. Try again in ${Math.ceil(wait / 60_000)} minute(s).`);
    const lock = await this.byId(username, id);
    if (!(await FolderLocks.verifyHash(password, lock.pwHash))) {
      this.throttle.fail(username);
      throw new AppError("INVALID_CREDENTIALS", "Wrong password.");
    }
    this.throttle.succeed(username);
    return lock;
  }

  async create(username: string, path: string, password: string, disguise: string | null): Promise<Lock> {
    const user = username.toLowerCase();
    const existing = await this.forUser(user);
    if (existing.length >= MAX_LOCKS_PER_USER) throw new AppError("CONFLICT", `You can lock up to ${MAX_LOCKS_PER_USER} folders.`);
    if (existing.some((l) => norm(l.path) === norm(path))) throw new AppError("CONFLICT", "That folder is already locked.");
    const id = randomBytes(16).toString("base64url");
    const pwHash = await FolderLocks.hash(password);
    await this.db.insert(folderLocks).values({
      id,
      username: user,
      pathEnc: this.seal(path, `path:${user}:${id}`),
      disguiseEnc: disguise ? this.seal(disguise, `disguise:${user}:${id}`) : null,
      pwHash,
      createdAt: Date.now(),
    });
    this.cache.delete(user);
    return { id, path, disguise, pwHash, vaultId: null };
  }

  async update(username: string, id: string, changes: { disguise?: string | null; password?: string; path?: string; vaultId?: string | null }): Promise<void> {
    const user = username.toLowerCase();
    const set: Partial<typeof folderLocks.$inferInsert> = {};
    if (changes.disguise !== undefined) set.disguiseEnc = changes.disguise ? this.seal(changes.disguise, `disguise:${user}:${id}`) : null;
    if (changes.password !== undefined) set.pwHash = await FolderLocks.hash(changes.password);
    if (changes.path !== undefined) set.pathEnc = this.seal(changes.path, `path:${user}:${id}`);
    if (changes.vaultId !== undefined) set.vaultId = changes.vaultId;
    if (!Object.keys(set).length) return;
    await this.db.update(folderLocks).set(set).where(and(eq(folderLocks.username, user), eq(folderLocks.id, id)));
    this.cache.delete(user);
  }

  async remove(username: string, id: string): Promise<void> {
    const user = username.toLowerCase();
    await this.db.delete(folderLocks).where(and(eq(folderLocks.username, user), eq(folderLocks.id, id)));
    this.cache.delete(user);
    for (const m of this.unlocked.values()) {
      m.get(id)?.fill(0);
      m.delete(id);
    }
  }

  /** After a rename: locks at or below `from` follow the folder to `to`. */
  async moved(username: string, from: string, to: string): Promise<void> {
    for (const l of await this.forUser(username)) {
      if (atOrUnder(l.path, from)) await this.update(username, l.id, { path: to + l.path.slice(from.length) });
    }
  }

  /**
   * After a delete finished: forget locks on folders that no longer exist.
   * A lock whose folder went to the Recycle Bin (`kept` says so) stays, so the
   * deleted copy is still protected and is locked again when restored.
   */
  async forgetUnder(username: string, paths: string[], kept: (lockPath: string) => Promise<boolean> = async () => false): Promise<void> {
    for (const l of await this.forUser(username)) {
      if (paths.some((p) => atOrUnder(l.path, p)) && !(await kept(l.path))) await this.remove(username, l.id);
    }
  }

  // --- Per-session unlock state (memory only) ----------------------------------

  unlock(sessionId: string, id: string, key: Buffer | null = null, username?: string): void {
    if (username) this.owners.set(sessionId, username.toLowerCase());
    // Bounded: forget the oldest session's unlocks if this ever grows large.
    if (this.unlocked.size >= 10_000 && !this.unlocked.has(sessionId)) {
      const oldest = this.unlocked.keys().next().value;
      if (oldest !== undefined) this.lockAll(oldest);
    }
    let m = this.unlocked.get(sessionId);
    if (!m) this.unlocked.set(sessionId, (m = new Map()));
    m.get(id)?.fill(0);
    m.set(id, key);
  }

  lock(sessionId: string, id: string): void {
    const m = this.unlocked.get(sessionId);
    m?.get(id)?.fill(0);
    m?.delete(id);
  }

  lockAll(sessionId: string): void {
    for (const k of this.unlocked.get(sessionId)?.values() ?? []) k?.fill(0);
    this.unlocked.delete(sessionId);
    this.owners.delete(sessionId);
  }

  /** Locks everything in a session known only by its stored hash (ending another device's session). */
  lockAllByHash(idHash: string): void {
    for (const sid of [...this.owners.keys()]) if (createHash("sha256").update(sid, "utf8").digest("hex") === idHash) this.lockAll(sid);
  }

  /** Locks one folder in every session of this account ("Lock now", TD-034). */
  lockEverywhere(username: string, id: string): void {
    const u = username.toLowerCase();
    for (const [sid, owner] of [...this.owners]) if (owner === u) this.lock(sid, id);
  }

  /** Locks everything in every session of this account (panic button). */
  lockUser(username: string): void {
    const u = username.toLowerCase();
    for (const [sid, owner] of [...this.owners]) if (owner === u) this.lockAll(sid);
  }

  /** The folder key of an unlocked encrypted folder in this session. */
  keyFor(sessionId: string, id: string): Buffer | null {
    return this.unlocked.get(sessionId)?.get(id) ?? null;
  }

  isUnlocked(sessionId: string, id: string): boolean {
    return this.unlocked.get(sessionId)?.has(id) ?? false;
  }

  // --- Queries used by the routes ---------------------------------------------

  /** Locks still locked for this session. */
  async closed(username: string, sessionId: string): Promise<Lock[]> {
    return (await this.forUser(username)).filter((l) => !this.isUnlocked(sessionId, l.id));
  }

  /** The innermost lock covering `path` (locked or not), if any. */
  async covering(username: string, path: string): Promise<Lock | null> {
    const hits = (await this.forUser(username)).filter((l) => atOrUnder(path, l.path));
    return hits.sort((a, b) => b.path.length - a.path.length)[0] ?? null;
  }

  /**
   * True when `path` is at or inside any locked folder, unlocked or not. Items
   * in the Recycle Bin count by where they came from, so their names stay out
   * of the audit log and recents too.
   */
  async inLockedArea(username: string, path: string): Promise<boolean> {
    return (await this.covering(username, fromRecycle(path))) !== null;
  }

  /** Refuse if `path` is a locked folder or inside one. */
  async guard(username: string, sessionId: string, path: string): Promise<void> {
    const p = fromRecycle(path);
    if ((await this.closed(username, sessionId)).some((l) => atOrUnder(p, l.path))) throw lockedError();
  }

  /** Refuse if `path` is, is inside, or contains a locked folder (zips, copies, deletes). */
  async guardTree(username: string, sessionId: string, path: string): Promise<void> {
    const p = fromRecycle(path);
    if ((await this.closed(username, sessionId)).some((l) => atOrUnder(p, l.path) || atOrUnder(l.path, p))) throw lockedError();
  }

  /** True if `path` is or contains any lock, locked or not (moves would lose it). */
  async containsLock(username: string, path: string): Promise<boolean> {
    return (await this.forUser(username)).some((l) => atOrUnder(l.path, path));
  }

  /**
   * Rewrites a listing for the browser. Items inside a locked folder are
   * dropped. A locked folder itself becomes an opaque item (disguise name, no
   * path, no dates or size), unless `dropRoots` (search results, where showing
   * a disguise for a match on the real name would give the disguise away).
   * Unlocked lock folders are marked so the UI can offer "Lock".
   */
  async present<T extends { path: string; name: string; isDir: boolean }>(
    username: string,
    sessionId: string,
    items: T[],
    opts: { dropRoots?: boolean } = {},
  ): Promise<{ items: (T | LockedItem)[]; dropped: number }> {
    const locks = await this.forUser(username);
    if (!locks.length) return { items, dropped: 0 };
    const out: (T | LockedItem)[] = [];
    let dropped = 0;
    const closed = locks.filter((l) => !this.isUnlocked(sessionId, l.id));
    for (const item of items) {
      const from = fromRecycle(item.path);
      if (closed.some((l) => norm(from).startsWith(norm(l.path) + "/"))) {
        dropped++;
        continue;
      }
      if (from !== item.path) {
        // In the Recycle Bin: a deleted locked folder is left out entirely
        // while locked (no disguise there), and shown plainly once unlocked.
        const ownLock = locks.find((l) => norm(l.path) === norm(from));
        if (ownLock && !this.isUnlocked(sessionId, ownLock.id)) dropped++;
        else out.push(item);
        continue;
      }
      const own = locks.find((l) => norm(l.path) === norm(item.path));
      if (!own) {
        out.push(item);
      } else if (this.isUnlocked(sessionId, own.id)) {
        out.push({ ...item, lock: { id: own.id, state: "unlocked" as const, disguise: own.disguise } });
      } else if (opts.dropRoots) {
        dropped++;
      } else {
        out.push({ name: own.disguise ?? item.name, path: `locked:${own.id}`, ref: "", isDir: true, lock: { id: own.id, state: "locked" } });
      }
    }
    return { items: out, dropped };
  }
}

export interface LockedItem {
  name: string;
  /** Opaque placeholder; never a real path. */
  path: string;
  ref: string;
  isDir: true;
  lock: { id: string; state: "locked" };
}

export const lockedError = () => new AppError("LOCKED", "This folder is locked. Unlock it with its password first.");
