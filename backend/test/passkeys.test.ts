import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { authed, cookieFrom, login, makeHarness, type Harness } from "./helpers.js";

/**
 * Passkey sign-in (TD-031), tested with a software authenticator that speaks
 * real WebAuthn (P-256, "none" attestation) and implements PRF as HMAC.
 */

const ORIGIN = "https://files.test";
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

// Minimal CBOR encoder: maps, ints, text, bytes.
function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  };
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("cbor: unsupported");
}

interface Cred {
  id: Buffer;
  key: KeyObject;
  prfSecret: Buffer;
  counter: number;
}

class SoftAuthenticator {
  creds: Cred[] = [];
  constructor(
    private readonly rpId = "files.test",
    private readonly origin = ORIGIN,
    private readonly prf = true,
  ) {}

  private prfOut(c: Cred, salt: string | undefined) {
    return this.prf && salt ? b64u(createHmac("sha256", c.prfSecret).update(Buffer.from(salt, "base64url")).digest()) : undefined;
  }

  create(options: { challenge: string }, prfSalt?: string) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const c: Cred = { id: randomBytes(16), key: privateKey, prfSecret: randomBytes(32), counter: 0 };
    this.creds.push(c);
    const jwk = publicKey.export({ format: "jwk" });
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(c.id.length);
    const authData = Buffer.concat([createHash("sha256").update(this.rpId).digest(), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), len, c.id, cose]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin: this.origin }));
    return {
      response: {
        id: b64u(c.id),
        rawId: b64u(c.id),
        type: "public-key",
        response: { clientDataJSON: b64u(clientData), attestationObject: b64u(cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]))), transports: ["internal"] },
        clientExtensionResults: {},
      },
      prf: this.prfOut(c, prfSalt),
    };
  }

  get(options: { challenge: string; allowCredentials?: { id: string }[] }, prfSalt?: string, pick = 0, override: { prf?: string } = {}) {
    const allowed = options.allowCredentials?.length ? this.creds.filter((c) => options.allowCredentials!.some((a) => a.id === b64u(c.id))) : this.creds;
    const c = allowed[pick]!;
    c.counter++;
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(c.counter);
    const authData = Buffer.concat([createHash("sha256").update(this.rpId).digest(), Buffer.from([0x05]), ctr]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: this.origin }));
    const sig = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientData).digest()]), c.key);
    return {
      response: {
        id: b64u(c.id),
        rawId: b64u(c.id),
        type: "public-key",
        response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(sig) },
        clientExtensionResults: {},
      },
      prf: "prf" in override ? override.prf : this.prfOut(c, prfSalt),
    };
  }
}

describe("passkeys", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ PUBLIC_ORIGIN: ORIGIN });
    device = undefined;
  });
  afterEach(async () => h.close());

  /** This test browser's "may use passkeys" cookie (TD-032). */
  let device: string | undefined;
  const post = (url: string, payload: unknown, cookie?: string, csrf?: string) =>
    h.app.inject({ method: "POST", url, payload: payload as never, ...(cookie ? authed(cookie, csrf) : { headers: { "x-csrf-token": "login" }, cookies: device ? { "__Host-sfm_device": device } : {} }) });

  const signIn = async (user: string, pw: string, otp?: string) => {
    const r = await login(h, user, pw, otp);
    expect(r.res.statusCode, r.res.body).toBe(200);
    device = cookieFrom(r.res, "__Host-sfm_device");
    expect(device).toBeTruthy();
    return { cookie: r.cookie!, csrf: r.body.csrfToken! };
  };

  /** Full set-up as the browser does it. */
  const enrol = async (auth: SoftAuthenticator, s: { cookie: string; csrf: string }, password: string, otp?: string, prfOnCreate = false) => {
    const start = await post("/api/auth/passkeys/start", { password, otp, name: "iPhone" }, s.cookie, s.csrf);
    expect(start.statusCode, start.body).toBe(200);
    const { options, prfSalt } = start.json() as { options: { challenge: string }; prfSalt: string };
    const created = auth.create(options, prfOnCreate ? prfSalt : undefined);
    const fin = await post("/api/auth/passkeys/finish", created, s.cookie, s.csrf);
    expect(fin.statusCode, fin.body).toBe(200);
    const f = fin.json() as { done: boolean; options?: { challenge: string; allowCredentials: { id: string }[] }; prfSalt?: string };
    if (f.done) return fin;
    return post("/api/auth/passkeys/prf", auth.get(f.options!, f.prfSalt), s.cookie, s.csrf);
  };

  const passkeyLogin = async (auth: SoftAuthenticator, override: { prf?: string } = {}, extra: Record<string, unknown> = {}) => {
    const o = await post("/api/auth/passkey/options", {});
    expect(o.statusCode).toBe(200);
    const { options, prfSalt } = o.json() as { options: { challenge: string; allowCredentials?: [] }; prfSalt: string };
    expect(options.allowCredentials ?? []).toEqual([]); // no account names revealed
    const a = { ...auth.get(options, prfSalt, 0, override), ...extra };
    return { res: await post("/api/auth/passkey/login", a), assertion: a };
  };

  it("sets up a passkey on a 2-step account and then signs in with it without a code", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("carol", "carol-pw", "123456");
    // DSM asks for the code when setting up.
    const noCode = await post("/api/auth/passkeys/start", { password: "carol-pw" }, s.cookie, s.csrf);
    expect(noCode.json().error.code).toBe("OTP_REQUIRED");
    expect((await enrol(auth, s, "carol-pw", "123456")).statusCode).toBe(200);
    expect(h.dsm.deviceTokens.size).toBe(1);

    const list = await h.app.inject({ method: "GET", url: "/api/auth/passkeys", ...authed(s.cookie) });
    expect(list.json()).toMatchObject({ available: true, items: [{ name: "iPhone" }] });

    // The password is not readable in the database.
    const dump = JSON.stringify(h.db.$client.prepare("SELECT * FROM passkeys").all());
    expect(dump).not.toContain("carol-pw");
    expect(dump).not.toContain([...h.dsm.deviceTokens.keys()][0]);

    await post("/api/auth/logout", {}, s.cookie, s.csrf);
    h.dsm.logins = [];
    const { res } = await passkeyLogin(auth);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ authenticated: true, username: "carol" });
    expect(h.dsm.logins).toEqual([{ account: "carol", otp: false, device: true }]);
    const c = cookieFrom(res)!;
    expect((await h.app.inject({ method: "GET", url: "/api/files/shares", ...authed(c) })).statusCode).toBe(200);
    const audit = h.db.$client.prepare("SELECT detail FROM audit_events WHERE event='login' AND outcome='success'").all() as { detail: string | null }[];
    expect(audit.map((a) => a.detail)).toContain("passkey");
  });

  it("saves straight away when the browser returns PRF at creation", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("alice", "alice-pw");
    const r = await enrol(auth, s, "alice-pw", undefined, true);
    expect(r.json()).toEqual({ done: true });
    expect((await passkeyLogin(auth)).res.statusCode).toBe(200);
  });

  it("refuses a wrong NAS password at set-up", async () => {
    const s = await signIn("alice", "alice-pw");
    const r = await post("/api/auth/passkeys/start", { password: "nope" }, s.cookie, s.csrf);
    expect(r.json().error.code).toBe("INVALID_CREDENTIALS");
    expect(h.db.$client.prepare("SELECT count(*) n FROM passkeys").get()).toEqual({ n: 0 });
  });

  it("refuses passkeys without PRF", async () => {
    const auth = new SoftAuthenticator(undefined, undefined, false);
    const s = await signIn("alice", "alice-pw");
    const r = await enrol(auth, s, "alice-pw");
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toMatch(/PRF/);
    expect(r.json().error.message).toMatch(/Details: provider not reported/);
    expect(h.db.$client.prepare("SELECT count(*) n FROM passkeys").get()).toEqual({ n: 0 });
  });

  it("passkeys without PRF (Bitwarden) work with this browser's own key, in this browser only", async () => {
    const auth = new SoftAuthenticator(undefined, undefined, false);
    const browserKey = b64u(randomBytes(32));
    const s = await signIn("carol", "carol-pw", "123456");
    const start = await post("/api/auth/passkeys/start", { password: "carol-pw", otp: "123456", name: "Bitwarden" }, s.cookie, s.csrf);
    const { options } = start.json() as { options: { challenge: string } };
    const fin = (await post("/api/auth/passkeys/finish", auth.create(options), s.cookie, s.csrf)).json() as { options: { challenge: string; allowCredentials: { id: string }[] } };
    const got = auth.get(fin.options);
    // A PIN is required for browser-key passkeys.
    expect((await post("/api/auth/passkeys/prf", { ...got, prf: browserKey, keySource: "device" }, s.cookie, s.csrf)).statusCode).toBe(400);
    const fin2 = (await post("/api/auth/passkeys/start", { password: "carol-pw", otp: "123456", name: "Bitwarden" }, s.cookie, s.csrf)).json() as { options: { challenge: string } };
    auth.creds = [];
    const f2 = (await post("/api/auth/passkeys/finish", auth.create(fin2.options), s.cookie, s.csrf)).json() as { options: { challenge: string } };
    const saved = await post("/api/auth/passkeys/prf", { ...auth.get(f2.options), prf: browserKey, keySource: "device", pin: "4821" }, s.cookie, s.csrf);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(JSON.stringify(h.db.$client.prepare("SELECT * FROM passkeys").all())).not.toContain("4821");
    const list = await h.app.inject({ method: "GET", url: "/api/auth/passkeys", ...authed(s.cookie) });
    expect(list.json().items[0]).toMatchObject({ name: "Bitwarden", keySource: "device" });

    // Same browser + PIN: works, and DSM skips the code.
    const dev = { keySource: "device", pin: "4821" };
    h.dsm.logins = [];
    expect((await passkeyLogin(auth, { prf: browserKey }, dev)).res.statusCode).toBe(200);
    expect(h.dsm.logins).toEqual([{ account: "carol", otp: false, device: true }]);
    // No PIN, or a wrong one.
    expect((await passkeyLogin(auth, { prf: browserKey }, { keySource: "device" })).res.json().error.message).toMatch(/PIN/);
    const wrong = (await passkeyLogin(auth, { prf: browserKey }, { ...dev, pin: "0000" })).res;
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.message).toMatch(/Wrong PIN.*4 tries left/);
    expect((await passkeyLogin(auth, { prf: browserKey }, dev)).res.statusCode).toBe(200);
    // A browser without the key (synced passkey on another device, or key wiped).
    const none = (await passkeyLogin(auth, { prf: undefined })).res;
    expect(none.statusCode).toBe(400);
    expect(none.json().error.message).toMatch(/where it was set up/);
    const other = (await passkeyLogin(auth, { prf: b64u(randomBytes(32)) }, dev)).res;
    expect(other.statusCode).toBe(401);
    expect(other.json().error.message).toMatch(/key for the passkey is gone/);
  });

  it("deletes a passkey after 5 wrong-key unlocks in a row", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("alice", "alice-pw");
    await enrol(auth, s, "alice-pw");
    for (let i = 0; i < 4; i++) expect((await passkeyLogin(auth, { prf: b64u(randomBytes(32)) })).res.statusCode).toBe(401);
    expect((await passkeyLogin(auth)).res.statusCode).toBe(200); // a success resets the count
    for (let i = 0; i < 4; i++) await passkeyLogin(auth, { prf: b64u(randomBytes(32)) });
    const last = (await passkeyLogin(auth, { prf: b64u(randomBytes(32)) })).res;
    expect(last.json().error.message).toMatch(/too many times and has been removed/);
    expect(h.db.$client.prepare("SELECT count(*) n FROM passkeys").get()).toEqual({ n: 0 });
  });

  it("browser-key passkeys need password + code after 30 days unused; PRF ones after 90", async () => {
    const dev = new SoftAuthenticator(undefined, undefined, false);
    const browserKey = b64u(randomBytes(32));
    const s = await signIn("alice", "alice-pw");
    const start = await post("/api/auth/passkeys/start", { password: "alice-pw", name: "Bitwarden" }, s.cookie, s.csrf);
    const fin = (await post("/api/auth/passkeys/finish", dev.create((start.json() as { options: { challenge: string } }).options), s.cookie, s.csrf)).json() as { options: { challenge: string } };
    expect((await post("/api/auth/passkeys/prf", { ...dev.get(fin.options), prf: browserKey, keySource: "device", pin: "1234" }, s.cookie, s.csrf)).statusCode).toBe(200);
    const extra = { keySource: "device", pin: "1234" };
    h.clock.now += 31 * 86_400_000;
    const r = (await passkeyLogin(dev, { prf: browserKey }, extra)).res;
    expect(r.statusCode).toBe(403);
    expect(r.json().error.message).toMatch(/30 days/);
    await signIn("alice", "alice-pw");
    expect((await passkeyLogin(dev, { prf: browserKey }, extra)).res.statusCode).toBe(200);

    const apple = new SoftAuthenticator();
    const s2 = await signIn("alice", "alice-pw");
    await enrol(apple, s2, "alice-pw");
    h.clock.now += 31 * 86_400_000;
    expect((await passkeyLogin(apple)).res.statusCode).toBe(200);
  });

  it("needs the right PRF output, a fresh challenge and the right site", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("alice", "alice-pw");
    await enrol(auth, s, "alice-pw");
    // Valid signature but wrong PRF output: can't open the secret.
    expect((await passkeyLogin(auth, { prf: b64u(randomBytes(32)) })).res.statusCode).toBe(401);
    // Replay of a used assertion.
    const ok = await passkeyLogin(auth);
    expect(ok.res.statusCode).toBe(200);
    expect((await post("/api/auth/passkey/login", ok.assertion)).statusCode).toBe(401);
    // Phishing site with the same rp id hash is refused by origin.
    const evil = new SoftAuthenticator("files.test", "https://evil.test");
    evil.creds = auth.creds;
    expect((await passkeyLogin(evil)).res.statusCode).toBe(401);
    // Unknown passkey.
    const other = new SoftAuthenticator();
    other.create({ challenge: "x" });
    expect((await passkeyLogin(other)).res.statusCode).toBe(401);
  });

  it("drops a passkey whose NAS password changed", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("alice", "alice-pw");
    await enrol(auth, s, "alice-pw");
    h.dsm.passwords.set("alice", "new-pw");
    const r = (await passkeyLogin(auth)).res;
    expect(r.json().error.message).toMatch(/password has changed/);
    expect(h.db.$client.prepare("SELECT count(*) n FROM passkeys").get()).toEqual({ n: 0 });
  });

  it("asks for password + code when DSM stops trusting the device", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("carol", "carol-pw", "123456");
    await enrol(auth, s, "carol-pw", "123456");
    h.dsm.deviceTokens.clear();
    const r = (await passkeyLogin(auth)).res;
    expect(r.json().error.code).toBe("OTP_REQUIRED");
  });

  it("removes a passkey (own account only)", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("alice", "alice-pw");
    await enrol(auth, s, "alice-pw");
    const id = b64u(auth.creds[0]!.id);
    const bob = await signIn("bob", "bob-pw");
    expect((await post(`/api/auth/passkeys/${id}/remove`, {}, bob.cookie, bob.csrf)).statusCode).toBe(404);
    expect((await post(`/api/auth/passkeys/${id}/remove`, {}, s.cookie, s.csrf)).statusCode).toBe(200);
    expect((await passkeyLogin(auth)).res.statusCode).toBe(401);
  });

  it("after the panic button, every device needs password + code before its passkey works again", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("carol", "carol-pw", "123456");
    await enrol(auth, s, "carol-pw", "123456");
    const phone = device;
    // A second browser that also signed in with password + code.
    const laptop = cookieFrom((await login(h, "carol", "carol-pw", "123456")).res, "__Host-sfm_device");
    device = laptop;
    expect((await passkeyLogin(auth)).res.statusCode).toBe(200);

    const s2 = await signIn("carol", "carol-pw", "123456");
    const out = await post("/api/auth/panic", {}, s2.cookie, s2.csrf);
    expect(out.statusCode).toBe(200);

    // Neither old browser can use the passkey now, not even the one that pressed panic.
    for (const d of [phone, laptop, device]) {
      device = d;
      const r = (await passkeyLogin(auth)).res;
      expect(r.statusCode).toBe(403);
      expect(r.json().error.message).toMatch(/password and verification code/);
    }
    // A full sign-in on one device re-enables the passkey there only.
    h.dsm.logins = [];
    await signIn("carol", "carol-pw", "123456");
    expect(h.dsm.logins).toEqual([{ account: "carol", otp: true, device: false }]);
    expect((await passkeyLogin(auth)).res.statusCode).toBe(200);
    device = laptop;
    expect((await passkeyLogin(auth)).res.statusCode).toBe(403);
  });

  it("a browser that never signed in with a password can't use a passkey", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("alice", "alice-pw");
    await enrol(auth, s, "alice-pw");
    device = undefined;
    expect((await passkeyLogin(auth)).res.statusCode).toBe(403);
    device = "made-up-value";
    expect((await passkeyLogin(auth)).res.statusCode).toBe(403);
  });

  it("another account's browser marker doesn't count", async () => {
    const auth = new SoftAuthenticator();
    const s = await signIn("alice", "alice-pw");
    await enrol(auth, s, "alice-pw");
    await signIn("bob", "bob-pw"); // replaces this browser's marker with bob's
    expect((await passkeyLogin(auth)).res.statusCode).toBe(403);
  });

  it("set-up needs a session and CSRF token", async () => {
    expect((await post("/api/auth/passkeys/start", { password: "x" })).statusCode).toBe(401);
    const s = await signIn("alice", "alice-pw");
    expect((await post("/api/auth/passkeys/start", { password: "alice-pw" }, s.cookie, "bad")).statusCode).toBe(403);
  });
});

describe("passkeys without PUBLIC_ORIGIN", () => {
  it("are switched off", async () => {
    const h = await makeHarness();
    try {
      const r = await h.app.inject({ method: "POST", url: "/api/auth/passkey/options", headers: { "x-csrf-token": "login" } });
      expect(r.json().error.code).toBe("NOT_CONFIGURED");
      expect((await h.app.inject({ method: "GET", url: "/api/auth/session" })).json()).toMatchObject({ passkeys: false });
    } finally {
      await h.close();
    }
  });
});
