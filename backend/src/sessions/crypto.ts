import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Key material is derived from SESSION_SECRET with HKDF so the encryption key
 * and the CSRF/HMAC key are independent.
 */
export class SessionCrypto {
  private readonly encKey: Buffer;
  private readonly macKey: Buffer;

  constructor(secret: string) {
    const ikm = Buffer.from(secret, "utf8");
    const salt = Buffer.from("synology-file-manager/v1", "utf8");
    this.encKey = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("session-encryption"), 32));
    this.macKey = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("csrf-hmac"), 32));
  }

  /** New opaque session id for the cookie (256 bits). */
  static newId(): string {
    return randomBytes(32).toString("base64url");
  }

  static hashId(id: string): string {
    return createHash("sha256").update(id, "utf8").digest("hex");
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encKey, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ["v1", iv.toString("base64url"), ct.toString("base64url"), tag.toString("base64url")].join(".");
  }

  /** Returns null if the value was tampered with or the secret changed. */
  decrypt(value: string): string | null {
    const parts = value.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.encKey, Buffer.from(parts[1]!, "base64url"));
      decipher.setAuthTag(Buffer.from(parts[3]!, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(parts[2]!, "base64url")), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }

  /** CSRF token bound to the session id; never stored. */
  csrfToken(sessionId: string): string {
    return createHmac("sha256", this.macKey).update(`csrf:${sessionId}`).digest("base64url");
  }

  verifyCsrf(sessionId: string, token: string | undefined): boolean {
    if (!token) return false;
    const expected = Buffer.from(this.csrfToken(sessionId));
    const given = Buffer.from(token);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}
