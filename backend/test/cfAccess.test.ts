import { describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import { CfAccessVerifier, type CertsFetcher } from "../src/security/cfAccess.js";
import { AppError } from "../src/errors.js";

const team = "team.cloudflareaccess.com";
const aud = "aud-tag";

async function keyPair(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256" };
  const sign = (email = "me@example.com") =>
    new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid }).setIssuer(`https://${team}`).setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(privateKey);
  return { jwk, sign };
}

/** A certs endpoint whose answer and health the test controls. */
function fakeCerts(initial: JSONWebKeySet) {
  const state = { set: initial, fail: false as false | "error" | "hang", calls: 0 };
  const fetchCerts: CertsFetcher = (url, signal) => {
    state.calls++;
    expect(url).toBe(`https://${team}/cdn-cgi/access/certs`);
    if (state.fail === "error") return Promise.reject(new Error("ECONNRESET"));
    if (state.fail === "hang")
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return Promise.resolve(structuredClone(state.set));
  };
  return { state, fetchCerts };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof AppError ? `${e.code}:${e.status}` : String(e);
  }
}

describe("Cloudflare Access keys (TD-036)", () => {
  it("keeps the last good keys when a refresh fails or hangs", async () => {
    const k1 = await keyPair("k1");
    const certs = fakeCerts({ keys: [k1.jwk] });
    let t = 0;
    const v = new CfAccessVerifier(team, aud, { fetchCerts: certs.fetchCerts, now: () => t, timeoutMs: 50 });
    expect(await v.verify(await k1.sign())).toBe("me@example.com");
    expect(certs.state.calls).toBe(1);

    // Cloudflare unreachable, then slow: requests keep working on the cached keys.
    certs.state.fail = "error";
    t += 10 * 60_000;
    expect(await codeOf((v as unknown as { keys: { refresh(): Promise<void> } }).keys.refresh())).toContain("EdgeKeysUnavailable");
    expect(await v.verify(await k1.sign())).toBe("me@example.com");
    certs.state.fail = "hang";
    expect(await v.verify(await k1.sign())).toBe("me@example.com");
    // No fetch on the request path while the cached keys are good.
    expect(certs.state.calls).toBe(2);
  });

  it("reports missing keys as a temporary 503, never as an invalid token", async () => {
    const k1 = await keyPair("k1");
    const certs = fakeCerts({ keys: [k1.jwk] });
    certs.state.fail = "hang";
    const v = new CfAccessVerifier(team, aud, { fetchCerts: certs.fetchCerts, timeoutMs: 20 });
    expect(await codeOf(v.verify(await k1.sign()))).toBe("EDGE_UNAVAILABLE:503");
    certs.state.fail = "error";
    expect(await codeOf(v.verify(await k1.sign()))).toBe("EDGE_UNAVAILABLE:503");
    // Once Cloudflare answers again it recovers by itself.
    certs.state.fail = false;
    expect(await v.verify(await k1.sign())).toBe("me@example.com");
  });

  it("still rejects bad tokens as invalid", async () => {
    const k1 = await keyPair("k1");
    const forger = await keyPair("k1"); // same key id, different key
    const certs = fakeCerts({ keys: [k1.jwk] });
    const v = new CfAccessVerifier(team, aud, { fetchCerts: certs.fetchCerts });
    expect(await codeOf(v.verify(await forger.sign()))).toBe("ACCESS_DENIED_EDGE:403");
    expect(await codeOf(v.verify("not.a.jwt"))).toBe("ACCESS_DENIED_EDGE:403");
    expect(await codeOf(v.verify(undefined))).toBe("ACCESS_DENIED_EDGE:403");
  });

  it("picks up a rotated key, refetching for unknown key ids at most once per cooldown", async () => {
    const k1 = await keyPair("k1");
    const k2 = await keyPair("k2");
    const certs = fakeCerts({ keys: [k1.jwk] });
    let t = 0;
    const v = new CfAccessVerifier(team, aud, { fetchCerts: certs.fetchCerts, now: () => t, cooldownMs: 30_000 });
    await v.verify(await k1.sign());

    t += 60_000;
    certs.state.set = { keys: [k1.jwk, k2.jwk] };
    expect(await v.verify(await k2.sign())).toBe("me@example.com");
    expect(certs.state.calls).toBe(2);

    // Garbage key ids don't make the NAS hammer Cloudflare.
    const k3 = await keyPair("k3");
    expect(await codeOf(v.verify(await k3.sign()))).toBe("ACCESS_DENIED_EDGE:403");
    expect(await codeOf(v.verify(await k3.sign()))).toBe("ACCESS_DENIED_EDGE:403");
    expect(certs.state.calls).toBe(2);

    // A new key id while Cloudflare is unreachable can't be judged: temporary, not invalid.
    t += 60_000;
    certs.state.fail = "error";
    expect(await codeOf(v.verify(await k3.sign()))).toBe("EDGE_UNAVAILABLE:503");
    expect(await v.verify(await k1.sign())).toBe("me@example.com");
  });

  it("stops trusting cached keys after maxStale without a successful refresh", async () => {
    const k1 = await keyPair("k1");
    const certs = fakeCerts({ keys: [k1.jwk] });
    let t = 0;
    const v = new CfAccessVerifier(team, aud, { fetchCerts: certs.fetchCerts, now: () => t, maxStaleMs: 60_000 });
    await v.verify(await k1.sign());
    certs.state.fail = "error";
    t += 61_000;
    expect(await codeOf(v.verify(await k1.sign()))).toBe("EDGE_UNAVAILABLE:503");
  });

  it("shares one fetch between many parallel requests", async () => {
    const k1 = await keyPair("k1");
    const certs = fakeCerts({ keys: [k1.jwk] });
    const v = new CfAccessVerifier(team, aud, { fetchCerts: certs.fetchCerts });
    const tok = await k1.sign();
    const ids = await Promise.all(Array.from({ length: 8 }, () => v.verify(tok)));
    expect(ids.every((id) => id === "me@example.com")).toBe(true);
    expect(certs.state.calls).toBe(1);
  });
});
