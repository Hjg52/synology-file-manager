import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnAbortService } from "@simplewebauthn/browser";
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { ApiError, endpoints, type SessionInfo } from "../api/client";
import { deviceSecret } from "./deviceKey";

/**
 * Passkeys (TD-031). The PRF extension gives a secret that only this passkey
 * can produce; the server uses it (with its own key) to unlock the NAS
 * password it keeps for passkey sign-in. Passkeys without PRF are refused.
 */

export const passkeysSupported = () => browserSupportsWebAuthn();

const fromB64u = (s: string) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const toB64u = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

function withPrf<T extends { extensions?: unknown }>(options: T, salt: string): T {
  // The PRF input must be bytes, which JSON can't carry.
  return { ...options, extensions: { ...(options.extensions as object), prf: { eval: { first: fromB64u(salt) } } } } as T;
}

/** Pulls the PRF output out of the credential so it can go to the server as text. */
function split<T extends { clientExtensionResults: unknown }>(cred: T): { response: T; prf?: string } {
  const ext = cred.clientExtensionResults as { prf?: { results?: { first?: ArrayBuffer | Uint8Array } } };
  const first = ext.prf?.results?.first;
  const prf = first ? toB64u(first) : undefined;
  return { response: { ...cred, clientExtensionResults: {} }, prf };
}

function friendly(e: unknown): Error {
  if (e instanceof ApiError) return e;
  const name = (e as Error)?.name;
  if (name === "NotAllowedError" || name === "AbortError") return new Error("Passkey request was cancelled.");
  if (name === "InvalidStateError") return new Error("This device already has a passkey for your account here.");
  return new Error("The passkey didn't work on this device.");
}

/** Asks the user for a PIN ("create": choose one; "enter": type it). null = cancelled. */
export type AskPin = (mode: "create" | "enter") => Promise<string | null>;
const cancelled = () => new Error("Passkey request was cancelled.");

export async function signInWithPasskey(askPin: AskPin): Promise<SessionInfo> {
  try {
    const { options, prfSalt } = await endpoints.passkeyOptions();
    const cred = await startAuthentication({ optionsJSON: withPrf(options as PublicKeyCredentialRequestOptionsJSON, prfSalt) });
    const out = split(cred);
    if (out.prf) return await endpoints.passkeyLogin(out);
    // No PRF (e.g. Bitwarden): use this browser's own key, if it has one (TD-033).
    const dev = await deviceSecret(fromB64u(prfSalt), false);
    if (!dev) return await endpoints.passkeyLogin(out);
    const pin = await askPin("enter");
    if (pin === null) throw cancelled();
    return await endpoints.passkeyLogin({ ...out, prf: dev, keySource: "device", pin });
  } catch (e) {
    throw friendly(e);
  } finally {
    WebAuthnAbortService.cancelCeremony();
  }
}

export async function addPasskey(body: { password: string; otp?: string; name: string }, askPin: AskPin): Promise<void> {
  const { options, prfSalt } = await endpoints.passkeyStart(body);
  try {
    const created = await startRegistration({ optionsJSON: withPrf(options as PublicKeyCredentialCreationOptionsJSON, prfSalt) });
    const fin = await endpoints.passkeyFinish(split(created));
    if (fin.done) return;
    // This browser didn't give the PRF output when creating: one more prompt.
    const got = await startAuthentication({ optionsJSON: withPrf(fin.options as PublicKeyCredentialRequestOptionsJSON, fin.prfSalt!) });
    const cExt = created.clientExtensionResults as { prf?: { enabled?: boolean } };
    const gExt = got.clientExtensionResults as { prf?: { results?: unknown } };
    const standalone = window.matchMedia?.("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
    const diag = [
      `create prf=${cExt.prf ? (cExt.prf.enabled === undefined ? "present" : `enabled:${cExt.prf.enabled}`) : "none"}`,
      `verify prf=${gExt.prf ? (gExt.prf.results ? "results" : "no results") : "none"}`,
      `via=${created.authenticatorAttachment ?? "unknown"}`,
      `app=${standalone ? "home screen" : "browser"}`,
    ].join(", ");
    const out = split(got);
    if (out.prf) {
      await endpoints.passkeyPrf(out);
      return;
    }
    // The passkey's provider has no PRF (e.g. Bitwarden on iOS): fall back to a
    // key held by this browser, so the passkey works here only (TD-033).
    const dev = await deviceSecret(fromB64u(fin.prfSalt!), true);
    if (!dev) {
      await endpoints.passkeyPrf({ ...out, diag });
      return;
    }
    const pin = await askPin("create");
    if (pin === null) throw cancelled();
    await endpoints.passkeyPrf({ ...out, diag, prf: dev, keySource: "device", pin });
  } catch (e) {
    throw friendly(e);
  }
}
