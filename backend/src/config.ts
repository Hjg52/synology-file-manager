import { z } from "zod";

/**
 * Application configuration, read once from environment variables.
 *
 * The app deliberately starts even when NAS access is not configured, so the
 * browser can show a setup/diagnostics screen. `configIssues` lists what is
 * missing; login is refused until it is empty.
 */

const boolish = z
  .enum(["true", "false", "1", "0", "yes", "no"])
  .transform((v) => v === "true" || v === "1" || v === "yes");

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("production"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  /** Base URL of DSM as reachable from inside the container, e.g. https://192.168.1.10:5001 */
  DSM_URL: z.string().optional(),
  /** Path to a PEM CA bundle used to verify the DSM HTTPS certificate. */
  DSM_CA_FILE: z.string().optional(),
  /** Set to false only for a self-signed DSM certificate on a trusted LAN/host link. */
  DSM_TLS_REJECT_UNAUTHORIZED: boolish.default(true),
  DSM_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),

  /** Secret used to encrypt DSM session ids at rest and derive CSRF tokens. >= 32 chars. */
  SESSION_SECRET: z.string().optional(),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(15),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(24 * 7).default(8),
  /** Use Secure + __Host- cookies. Must be true behind Cloudflare (HTTPS). */
  COOKIE_SECURE: boolish.default(true),

  /** Public origin of the app, e.g. https://files.example.com. Used for Origin checks. */
  PUBLIC_ORIGIN: z.string().optional(),
  /** Fastify trustProxy value: "true", a hop count, or comma-separated IPs/CIDRs. */
  TRUST_PROXY: z.string().default("loopback,uniquelocal"),

  /** Cloudflare Access: both must be set to enforce JWT validation. */
  CF_ACCESS_TEAM_DOMAIN: z.string().optional(),
  CF_ACCESS_AUD: z.string().optional(),
  /**
   * Optional second lock: only these Cloudflare Access identities (emails,
   * comma-separated, case-insensitive) may use the app, even if the Access
   * policy in the Cloudflare dashboard is ever loosened by mistake.
   */
  CF_ACCESS_ALLOWED_EMAILS: z.string().optional(),
  /**
   * In production the app refuses sign-in unless Cloudflare Access validation
   * is configured. Set true only for a LAN-only or other private deployment.
   */
  ALLOW_WITHOUT_CF_ACCESS: boolish.default(false),

  /**
   * Let the browser keep thumbnails and media in its cache (faster, but copies
   * sit on the device's disk until sign-out clears them). Off by default.
   */
  MEDIA_BROWSER_CACHE: boolish.default(false),
  /** Days to keep the audit log (sign-ins with IP, file operations with paths). */
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),

  DATA_DIR: z.string().default("./data"),
  STATIC_DIR: z.string().optional(),
  /** Key that encrypts folder-lock records. Default: DATA_DIR/folder-locks.key (created on first start). Back it up with the database. */
  FOLDER_LOCK_KEY_FILE: z.string().optional(),

  /** Largest single file accepted for upload (bytes). Default 20 GiB. */
  UPLOAD_MAX_BYTES: z.coerce.number().int().min(1024 * 1024).max(2 ** 50).default(20 * 1024 ** 3),
  /** Where chunked uploads are staged before being pushed to DSM. Default: DATA_DIR/uploads. */
  UPLOAD_STAGING_DIR: z.string().optional(),
  /** How long the push of one staged file to DSM may take. */
  UPLOAD_PUSH_TIMEOUT_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(120),
  /** How an uploaded file is checked once on the NAS: md5 (DSM hashes it, compared end to end), size, or off. */
  UPLOAD_VERIFY: z.enum(["md5", "size", "off"]).default("md5"),

  LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100).default(10),
  ACCOUNT_LOCKOUT_THRESHOLD: z.coerce.number().int().min(3).max(100).default(8),
  ACCOUNT_LOCKOUT_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(15),
});

export type Env = z.infer<typeof EnvSchema>;

export interface AppConfig extends Env {
  dsmUrl: URL | null;
  publicOrigin: string | null;
  cfAccessEnabled: boolean;
  cfAllowedEmails: string[] | null;
  trustProxy: boolean | number | string[];
  configIssues: string[];
}

function parseTrustProxy(value: string): boolean | number | string[] {
  const v = value.trim();
  if (v === "true") return true;
  if (v === "false" || v === "") return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${details}`);
  }
  const e = parsed.data;
  const issues: string[] = [];

  let dsmUrl: URL | null = null;
  if (!e.DSM_URL) {
    issues.push("DSM_URL is not set. Set it to the DSM address reachable from the container, e.g. https://192.168.1.10:5001.");
  } else {
    try {
      dsmUrl = new URL(e.DSM_URL);
      if (dsmUrl.protocol !== "https:" && dsmUrl.protocol !== "http:") {
        issues.push("DSM_URL must start with http:// or https://.");
        dsmUrl = null;
      } else if (dsmUrl.username || dsmUrl.password) {
        issues.push("DSM_URL must not contain credentials.");
        dsmUrl = null;
      }
    } catch {
      issues.push("DSM_URL is not a valid URL.");
    }
  }

  if (!e.SESSION_SECRET || e.SESSION_SECRET.length < 32) {
    issues.push("SESSION_SECRET must be set to a random string of at least 32 characters (e.g. `openssl rand -base64 48`).");
  }

  let publicOrigin: string | null = null;
  if (e.PUBLIC_ORIGIN) {
    try {
      publicOrigin = new URL(e.PUBLIC_ORIGIN).origin;
    } catch {
      issues.push("PUBLIC_ORIGIN is not a valid URL.");
    }
  }

  const cfAccessEnabled = Boolean(e.CF_ACCESS_TEAM_DOMAIN && e.CF_ACCESS_AUD);
  if (Boolean(e.CF_ACCESS_TEAM_DOMAIN) !== Boolean(e.CF_ACCESS_AUD)) {
    issues.push("Set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD to enable Cloudflare Access validation, or neither.");
  } else if (!cfAccessEnabled && e.NODE_ENV === "production" && !e.ALLOW_WITHOUT_CF_ACCESS) {
    issues.push("Cloudflare Access validation is required in production: set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD (or ALLOW_WITHOUT_CF_ACCESS=true for a private, LAN-only deployment).");
  }
  const cfAllowedEmails = e.CF_ACCESS_ALLOWED_EMAILS
    ? e.CF_ACCESS_ALLOWED_EMAILS.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)
    : null;
  if (cfAllowedEmails && !cfAccessEnabled) issues.push("CF_ACCESS_ALLOWED_EMAILS needs CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD.");

  return {
    ...e,
    dsmUrl,
    publicOrigin,
    cfAccessEnabled,
    cfAllowedEmails: cfAllowedEmails?.length ? cfAllowedEmails : null,
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    configIssues: issues,
  };
}
