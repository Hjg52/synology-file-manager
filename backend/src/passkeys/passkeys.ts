import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scrypt } from "node:crypto";
import { and, asc, eq, lt } from "drizzle-orm";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type WebAuthnCredential,
} from "@simplewebauthn/server";
import type { Db } from "../db/client.js";
import { passkeys, trustedBrowsers } from "../db/schema.js";
import { AppError } from "../errors.js";

/**
 * Passkey sign-in (TD-031).
 *
 * DSM has no API that accepts a passkey, so the app signs in to DSM for the
 * user with their own DSM password and a DSM "trusted device" token (which
 * lets DSM skip the 2-step code). Both are kept in `secretEnc`, encrypted with
 * a key derived from the passkey's PRF output and SESSION_SECRET. The PRF
 * output never leaves the user's device except inside a sign-in request, and
 * is never stored, so a copy of the database (even with the .env) can't be
 * opened without the passkey itself. Passkeys without PRF are refused.
 */

const CHALLENGE_TTL_MS = 2 * 60_000;
const ENROL_TTL_MS = 5 * 60_000;
const MAX_PENDING = 200;
const MAX_PER_USER = 10;
const MAX_BROWSERS_PER_USER = 20;
/** Wrong-key unlocks in a row before a passkey is deleted. */
const MAX_FAILURES = 5;
/** Browser-key (no-PRF) passkeys need password + code after this long unused (TD-033). */
export const DEVICE_KEY_TRUST_DAYS = 30;
/** A browser that hasn't signed in for this long must use password + code again. */
export const BROWSER_TRUST_DAYS = 90;

export interface PasskeySecret {
  password: string;
  deviceId?: string;
  deviceName?: string;
}

interface Enrolment {
  username: string;
  secret: PasskeySecret;
  name: string;
  challenge: string;
  expires: number;
  /** Set after create(): the new credential, waiting for its PRF output. */
  cred?: WebAuthnCredential;
  /** Which passkey provider saved it (AAGUID), for the error message only. */
  aaguid?: string;
}

export type KeySource = "prf" | "device";

export interface PasskeyInfo {
  id: string;
  name: string;
  /** "device": only works in the browser where it was set up (TD-033). */
  keySource: KeySource;
  createdAt: number;
  lastUsedAt: number | null;
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

export class Passkeys {
  readonly rpID: string;
  readonly origin: string;
  /** Fixed PRF input; the output differs per passkey anyway. */
  readonly prfSalt = b64u(createHash("sha256").update("synology-file-manager passkey prf v1").digest());
  private readonly serverKey: Buffer;
  private readonly loginChallenges = new Map<string, number>();
  private readonly enrolments = new Map<string, Enrolment>();

  constructor(
    private readonly db: Db,
    secret: string,
    publicOrigin: string,
    private readonly now: () => number = Date.now,
  ) {
    this.origin = publicOrigin;
    this.rpID = new URL(publicOrigin).hostname;
    this.serverKey = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("synology-file-manager/v1"), Buffer.from("passkey-secret"), 32));
  }

  // --- storage ---------------------------------------------------------------

  async list(username: string): Promise<PasskeyInfo[]> {
    const rows = await this.db.select().from(passkeys).where(eq(passkeys.username, username));
    return rows.map((r) => ({ id: r.id, name: r.name, keySource: r.keySource as KeySource, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt ?? null })).sort((a, b) => a.createdAt - b.createdAt);
  }

  async remove(username: string, id: string): Promise<boolean> {
    const before = await this.db.select({ id: passkeys.id }).from(passkeys).where(and(eq(passkeys.id, id), eq(passkeys.username, username)));
    if (!before.length) return false;
    await this.db.delete(passkeys).where(and(eq(passkeys.id, id), eq(passkeys.username, username)));
    return true;
  }

  /** Removes a passkey by id whatever its account (its secret went stale). */
  async drop(id: string): Promise<void> {
    await this.db.delete(passkeys).where(eq(passkeys.id, id));
  }

  // --- trusted browsers (TD-032) ------------------------------------------------

  /** After a password (+ code) sign-in: returns a new cookie value for this browser. */
  async trustBrowser(username: string, previous: string | undefined): Promise<string> {
    if (previous) await this.db.delete(trustedBrowsers).where(eq(trustedBrowsers.idHash, hash(previous)));
    const token = randomBytes(32).toString("base64url");
    const t = this.now();
    await this.db.insert(trustedBrowsers).values({ idHash: hash(token), username, createdAt: t, lastUsedAt: t });
    const rows = await this.db.select({ idHash: trustedBrowsers.idHash }).from(trustedBrowsers).where(eq(trustedBrowsers.username, username)).orderBy(asc(trustedBrowsers.lastUsedAt));
    for (const r of rows.slice(0, Math.max(0, rows.length - MAX_BROWSERS_PER_USER))) await this.db.delete(trustedBrowsers).where(eq(trustedBrowsers.idHash, r.idHash));
    return token;
  }

  async browserTrusted(token: string | undefined, username: string, maxDays = BROWSER_TRUST_DAYS): Promise<boolean> {
    if (!token) return false;
    const [row] = await this.db.select().from(trustedBrowsers).where(eq(trustedBrowsers.idHash, hash(token)));
    if (!row || row.username !== username) return false;
    if (row.lastUsedAt < this.now() - Math.min(maxDays, BROWSER_TRUST_DAYS) * 86_400_000) return false;
    await this.db.update(trustedBrowsers).set({ lastUsedAt: this.now() }).where(eq(trustedBrowsers.idHash, row.idHash));
    return true;
  }

  /** Panic button: no browser may use a passkey until it signs in with password (+ code) again. */
  async forgetBrowsers(username: string): Promise<void> {
    await this.db.delete(trustedBrowsers).where(eq(trustedBrowsers.username, username));
  }

  async pruneBrowsers(): Promise<void> {
    await this.db.delete(trustedBrowsers).where(lt(trustedBrowsers.lastUsedAt, this.now() - BROWSER_TRUST_DAYS * 86_400_000));
  }

  // --- enrolment ---------------------------------------------------------------

  /**
   * Step 1, after DSM accepted the password (and code): returns creation
   * options. The password is held in memory for at most 5 minutes.
   */
  async startEnrolment(sessionKey: string, username: string, secret: PasskeySecret, name: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
    this.gc();
    const existing = await this.db.select({ id: passkeys.id, transports: passkeys.transports }).from(passkeys).where(eq(passkeys.username, username));
    if (existing.length >= MAX_PER_USER) throw new AppError("CONFLICT", `You already have ${MAX_PER_USER} passkeys. Remove one first.`);
    const options = await generateRegistrationOptions({
      rpName: "Files",
      rpID: this.rpID,
      userName: username,
      userID: randomBytes(16),
      attestationType: "none",
      excludeCredentials: existing.map((e) => ({ id: e.id, transports: e.transports ? (JSON.parse(e.transports) as string[]) : undefined })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      timeout: 120_000,
    });
    this.enrolments.set(sessionKey, { username, secret, name, challenge: options.challenge, expires: this.now() + ENROL_TTL_MS });
    return options;
  }

  /**
   * Step 2: the new passkey. If the browser already returned the PRF output
   * the passkey is saved; otherwise one more Face ID / PIN prompt is needed
   * to get it, and the returned options are for that.
   */
  async finishRegistration(sessionKey: string, response: RegistrationResponseJSON, prf: string | undefined, source: KeySource = "prf", pin?: string): Promise<{ done: true } | { done: false; options: PublicKeyCredentialRequestOptionsJSON }> {
    const e = this.enrolment(sessionKey);
    const v = await verifyRegistrationResponse({
      response,
      expectedChallenge: e.challenge,
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      requireUserVerification: true,
    }).catch(() => ({ verified: false as const }));
    if (!v.verified) throw new AppError("INVALID_REQUEST", "The passkey couldn't be verified. Try again.");
    e.cred = v.registrationInfo.credential;
    e.aaguid = v.registrationInfo.aaguid;
    if (prf) {
      await this.save(sessionKey, e, prf, source, pin);
      return { done: true };
    }
    const options = await generateAuthenticationOptions({
      rpID: this.rpID,
      allowCredentials: [{ id: e.cred.id, transports: e.cred.transports }],
      userVerification: "required",
      timeout: 120_000,
    });
    e.challenge = options.challenge;
    return { done: false, options };
  }

  /** Step 3 (only when step 2 had no PRF output). */
  async finishPrf(sessionKey: string, response: AuthenticationResponseJSON, prf: string | undefined, diag?: string, source: KeySource = "prf", pin?: string): Promise<void> {
    const e = this.enrolment(sessionKey);
    if (!e.cred || response.id !== e.cred.id) throw new AppError("INVALID_REQUEST", "Use the passkey you just created.");
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: e.challenge,
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      credential: e.cred,
      requireUserVerification: true,
    }).catch(() => ({ verified: false }));
    if (!v.verified) throw new AppError("INVALID_REQUEST", "The passkey couldn't be verified. Try again.");
    if (!prf) {
      this.enrolments.delete(sessionKey);
      throw new AppError(
        "INVALID_REQUEST",
        `This passkey can't be used here: it doesn't support the PRF feature this app needs to keep your NAS password encrypted. Use an iPhone/iPad/Mac passkey (iOS/macOS 18 or later), Google Password Manager, or a recent security key. Remove the passkey you just made from your password manager. (Details: ${providerName(e.aaguid)}${diag ? `, ${diag}` : ""})`,
      );
    }
    await this.save(sessionKey, e, prf, source, pin);
  }

  cancelEnrolment(sessionKey: string): void {
    this.enrolments.delete(sessionKey);
  }

  private enrolment(sessionKey: string): Enrolment {
    this.gc();
    const e = this.enrolments.get(sessionKey);
    if (!e) throw new AppError("INVALID_REQUEST", "Passkey setup timed out. Start again.");
    return e;
  }

  private async save(sessionKey: string, e: Enrolment, prf: string, source: KeySource, pin?: string): Promise<void> {
    if (source === "device" && pin === undefined) throw new AppError("INVALID_REQUEST", "Choose a PIN for this passkey.");
    this.enrolments.delete(sessionKey);
    const cred = e.cred!;
    const key = await this.key(prf, cred.id, source === "device" ? pin : undefined);
    const t = this.now();
    try {
      await this.db.insert(passkeys).values({
        id: cred.id,
        username: e.username,
        name: e.name,
        publicKey: b64u(cred.publicKey),
        counter: cred.counter,
        transports: cred.transports ? JSON.stringify(cred.transports) : null,
        secretEnc: seal(key, JSON.stringify(e.secret), aad(e.username, cred.id)),
        createdAt: t,
        lastUsedAt: null,
        keySource: source,
      });
    } finally {
      key.fill(0);
    }
  }

  // --- sign-in -------------------------------------------------------------------

  async loginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    this.gc();
    if (this.loginChallenges.size >= MAX_PENDING) throw new AppError("TOO_MANY_ATTEMPTS", "Too many sign-in attempts. Try again in a minute.");
    // Discoverable: no account name is asked for or revealed.
    const options = await generateAuthenticationOptions({ rpID: this.rpID, userVerification: "required", timeout: 120_000 });
    this.loginChallenges.set(options.challenge, this.now() + CHALLENGE_TTL_MS);
    return options;
  }

  /** Verifies a sign-in and opens the passkey's secret. */
  async verifyLogin(response: AuthenticationResponseJSON, prf: string | undefined, pin?: string): Promise<{ id: string; username: string; keySource: KeySource; secret: PasskeySecret }> {
    const fail = () => new AppError("UNAUTHENTICATED", "That passkey wasn't accepted. Sign in with your password instead.");
    const [row] = await this.db.select().from(passkeys).where(eq(passkeys.id, response.id));
    const consume = (c: string) => {
      const exp = this.loginChallenges.get(c);
      this.loginChallenges.delete(c);
      return exp !== undefined && exp > this.now();
    };
    if (!row) {
      // Still use up the challenge so it can't be replayed.
      try {
        consume(JSON.parse(Buffer.from(response.response.clientDataJSON, "base64url").toString("utf8")).challenge);
      } catch {
        /* ignore */
      }
      throw fail();
    }
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: consume,
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      credential: { id: row.id, publicKey: Buffer.from(row.publicKey, "base64url"), counter: row.counter, transports: row.transports ? (JSON.parse(row.transports) as string[]) : undefined },
      requireUserVerification: true,
    }).catch(() => ({ verified: false, authenticationInfo: undefined }));
    if (!v.verified || !v.authenticationInfo) throw fail();
    if (!prf) {
      throw new AppError(
        "INVALID_REQUEST",
        row.keySource === "device"
          ? "This passkey only works in the browser or home-screen app where it was set up. Sign in with your password here, then add a passkey on this device."
          : "This browser didn't unlock the passkey's key (PRF). Sign in with your password instead.",
      );
    }
    if (row.keySource === "device" && pin === undefined) throw new AppError("INVALID_REQUEST", "Enter your passkey PIN.");
    const key = await this.key(prf, row.id, row.keySource === "device" ? pin : undefined);
    let secret: PasskeySecret;
    try {
      const plain = open(key, row.secretEnc, aad(row.username, row.id));
      if (plain === null) {
        // Right passkey, wrong key: someone may be guessing. Too many in a row and it goes.
        if (row.failures + 1 >= MAX_FAILURES) {
          await this.drop(row.id);
          throw new AppError("UNAUTHENTICATED", "This passkey failed to unlock too many times and has been removed. Sign in with your password and set it up again.");
        }
        await this.db.update(passkeys).set({ failures: row.failures + 1 }).where(eq(passkeys.id, row.id));
        if (row.keySource === "device") {
          const left = MAX_FAILURES - row.failures - 1;
          throw new AppError(
            "UNAUTHENTICATED",
            `Wrong PIN, or this browser's key for the passkey is gone (for example after the panic button or clearing website data). ${left} ${left === 1 ? "try" : "tries"} left before the passkey is removed.`,
          );
        }
        throw fail();
      }
      secret = JSON.parse(plain) as PasskeySecret;
    } finally {
      key.fill(0);
    }
    await this.db.update(passkeys).set({ counter: v.authenticationInfo.newCounter, lastUsedAt: this.now(), failures: 0 }).where(eq(passkeys.id, row.id));
    return { id: row.id, username: row.username, keySource: row.keySource as KeySource, secret };
  }

  // --- helpers ---------------------------------------------------------------------

  /**
   * Key for a passkey's secret. Browser-key passkeys (TD-033) also mix in a
   * PIN, stretched with scrypt, so the browser's key alone isn't enough; the
   * PIN is never stored and wrong guesses count towards MAX_FAILURES.
   */
  private async key(prf: string, credId: string, pin?: string): Promise<Buffer> {
    const out = Buffer.from(prf, "base64url");
    if (out.length < 32) throw new AppError("INVALID_REQUEST", "Invalid passkey key.");
    const parts = [out, this.serverKey];
    if (pin !== undefined) {
      parts.push(
        await new Promise<Buffer>((resolve, reject) =>
          scrypt(pin, `sfm-passkey-pin|${credId}`, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, k) => (err ? reject(err) : resolve(k))),
        ),
      );
    }
    const ikm = Buffer.concat(parts);
    out.fill(0);
    parts[2]?.fill(0);
    const k = Buffer.from(hkdfSync("sha256", ikm, Buffer.from(credId, "utf8"), Buffer.from("passkey-secret-v1"), 32));
    ikm.fill(0);
    return k;
  }

  private gc(): void {
    const t = this.now();
    for (const [c, exp] of this.loginChallenges) if (exp <= t) this.loginChallenges.delete(c);
    for (const [k, e] of this.enrolments) if (e.expires <= t) this.enrolments.delete(k);
  }
}

/** Well-known passkey providers (public AAGUIDs), to make the PRF error actionable. */
const PROVIDERS: Record<string, string> = {
  "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "Apple Passwords (iCloud Keychain)",
  "dd4ec289-e01d-41c9-bb89-70fa845d4bf2": "Apple Passwords (iCloud Keychain, managed)",
  "00000000-0000-0000-0000-000000000000": "provider not reported",
  "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
  "d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
  "531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
  "50726f74-6f6e-5061-7373-50726f746f6e": "Proton Pass",
  "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Password Manager",
  "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
  "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
  "6028b017-b1d4-4c02-b4b3-afcdafc96bb2": "Windows Hello",
};
const providerName = (aaguid: string | undefined) => (aaguid ? (PROVIDERS[aaguid] ?? `provider ${aaguid}`) : "provider unknown");

const hash = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

const aad = (username: string, id: string) => Buffer.from(`passkey|${username}|${id}`, "utf8");

function seal(key: Buffer, plaintext: string, ad: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(ad);
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return ["v1", b64u(iv), b64u(ct), b64u(c.getAuthTag())].join(".");
}

function open(key: Buffer, value: string, ad: Buffer): string | null {
  const p = value.split(".");
  if (p.length !== 4 || p[0] !== "v1") return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(p[1]!, "base64url"));
    d.setAAD(ad);
    d.setAuthTag(Buffer.from(p[3]!, "base64url"));
    return Buffer.concat([d.update(Buffer.from(p[2]!, "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}
