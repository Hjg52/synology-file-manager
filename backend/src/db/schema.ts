import { sqliteTable, text, integer, index, primaryKey } from "drizzle-orm/sqlite-core";

/**
 * Application metadata only. This database never stores NAS file contents or
 * any copy of DSM permissions. The only Synology password it holds is inside
 * a passkey's `secretEnc`, which needs that passkey (PRF) to open (TD-031).
 */

/** One row per signed-in browser session. */
export const sessions = sqliteTable(
  "sessions",
  {
    /** SHA-256 of the opaque cookie value; the raw value is never stored. */
    idHash: text("id_hash").primaryKey(),
    username: text("username").notNull(),
    /** AES-256-GCM encrypted JSON {sid, synoToken}. */
    dsmSessionEnc: text("dsm_session_enc").notNull(),
    /** Cloudflare Access identity bound at login, when Access is enabled. */
    edgeIdentity: text("edge_identity"),
    createdAt: integer("created_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    userAgent: text("user_agent"),
    ip: text("ip"),
  },
  (t) => [index("sessions_expires_idx").on(t.expiresAt), index("sessions_username_idx").on(t.username)],
);

/** Security-relevant events. Never contains passwords, sids or tokens. */
export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: integer("at").notNull(),
    event: text("event").notNull(),
    outcome: text("outcome").notNull(),
    username: text("username"),
    ip: text("ip"),
    detail: text("detail"),
  },
  (t) => [index("audit_at_idx").on(t.at)],
);

/**
 * Per-user favourites: saved paths only. Never used for authorisation; every
 * listing/opening of a favourite is a DSM call with the user's own session.
 */
export const favourites = sqliteTable(
  "favourites",
  {
    username: text("username").notNull(),
    path: text("path").notNull(),
    name: text("name").notNull(),
    isDir: integer("is_dir", { mode: "boolean" }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.username, t.path] })],
);

/**
 * Per-user recently opened files (display only, newest 12 kept). Stored here
 * instead of browser storage so names don't stay on a shared computer.
 */
export const recents = sqliteTable(
  "recents",
  {
    username: text("username").notNull(),
    path: text("path").notNull(),
    name: text("name").notNull(),
    modifiedAt: integer("modified_at"),
    openedAt: integer("opened_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.username, t.path] }), index("recents_user_idx").on(t.username, t.openedAt)],
);

/**
 * Per-user folder locks (TD-019). Path and disguise name are encrypted with
 * the folder-lock key; the password is a scrypt hash. Never used to grant
 * access: a lock can only hide or refuse, DSM still decides everything else.
 */
export const folderLocks = sqliteTable(
  "folder_locks",
  {
    id: text("id").primaryKey(),
    username: text("username").notNull(),
    pathEnc: text("path_enc").notNull(),
    disguiseEnc: text("disguise_enc"),
    pwHash: text("pw_hash").notNull(),
    createdAt: integer("created_at").notNull(),
    /** Set once the folder's files are encrypted on the NAS (TD-022). */
    vaultId: text("vault_id"),
  },
  (t) => [index("folder_locks_user_idx").on(t.username)],
);

/**
 * Passkeys (TD-031). `secretEnc` = AES-256-GCM of {DSM password, DSM trusted-
 * device token} under HKDF(passkey PRF output + SESSION_SECRET). The PRF
 * output only exists on the user's device and in memory during sign-in.
 */
export const passkeys = sqliteTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    username: text("username").notNull(),
    name: text("name").notNull(),
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull(),
    transports: text("transports"),
    secretEnc: text("secret_enc").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    /** 'prf' (key from the passkey) or 'device' (key held by one browser), TD-033. */
    keySource: text("key_source").notNull().default("prf"),
    /** Wrong-key unlock attempts in a row; at MAX_FAILURES the passkey is deleted. */
    failures: integer("failures").notNull().default(0),
  },
  (t) => [index("passkeys_user_idx").on(t.username)],
);

/**
 * Browsers that may use passkey sign-in (TD-032): only those that signed in
 * with password (+ 2-step code) since the account's last panic. The cookie
 * value is random; only its SHA-256 is stored.
 */
export const trustedBrowsers = sqliteTable(
  "trusted_browsers",
  {
    idHash: text("id_hash").primaryKey(),
    username: text("username").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at").notNull(),
  },
  (t) => [index("trusted_browsers_user_idx").on(t.username)],
);

/** Auto-empty timer for Recently deleted (TD-039). No row = off. Holds no file names. */
export const trashSettings = sqliteTable("trash_settings", {
  username: text("username").primaryKey(),
  days: integer("days").notNull(),
  lastRunAt: integer("last_run_at").notNull(),
});
