/**
 * Device-held key for passkeys whose provider has no PRF (e.g. Bitwarden on
 * iOS), TD-033. A random HMAC key is generated in this browser as a
 * non-extractable CryptoKey and kept in IndexedDB: page scripts can use it but
 * can't read it out. HMAC(salt) stands in for the passkey's PRF output, so the
 * server still can't open the NAS password on its own. The key lives only in
 * this browser (or home-screen app); the panic button's Clear-Site-Data
 * removes it.
 */

const DB = "sfm-device";
const STORE = "keys";
const ID = "passkey-v1";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function getKey(create: boolean): Promise<CryptoKey | null> {
  const existing = (await tx("readonly", (s) => s.get(ID))) as CryptoKey | undefined;
  if (existing || !create) return existing ?? null;
  const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  await tx("readwrite", (s) => s.put(key, ID));
  return key;
}

const toB64u = (buf: ArrayBuffer) => {
  let s = "";
  for (const x of new Uint8Array(buf)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** The device secret for this salt (base64url), or null if this browser has no key and `create` is false. */
export async function deviceSecret(salt: Uint8Array<ArrayBuffer>, create: boolean): Promise<string | null> {
  try {
    const key = await getKey(create);
    if (!key) return null;
    return toB64u(await crypto.subtle.sign("HMAC", key, salt));
  } catch {
    return null;
  }
}
