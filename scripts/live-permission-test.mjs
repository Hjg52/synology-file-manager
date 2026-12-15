#!/usr/bin/env node
/**
 * Phase 1 live verification against a REAL deployment and REAL DSM.
 *
 * Signs in as two DSM accounts through the app's own API and checks that
 * DSM's permissions are reflected. Passwords are typed interactively (hidden),
 * held only in memory, and never written or printed.
 *
 * Usage:
 *   node scripts/live-permission-test.mjs --url http://<nas-ip>:8090 \
 *        --restricted-path /<share-or-folder-user-B-cannot-read> \
 *        [--file /<share>/<file-user-A-can-read>]
 *
 * If the app runs with COOKIE_SECURE=true and you test over plain http, that's
 * fine: this script handles cookies itself.
 */
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    "restricted-path": { type: "string" },
    file: { type: "string" },
    "cf-token": { type: "string" },
  },
});
if (!args.url || !args["restricted-path"]) {
  console.error("Usage: --url <app url> --restricted-path </share/path B cannot read> [--file </share/file A can read>]");
  process.exit(2);
}
const base = args.url.replace(/\/+$/, "");
const results = [];
const record = (name, pass, note = "") => {
  results.push({ name, pass, note });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${note ? `  (${note})` : ""}`);
};

// One readline for the whole run; lines are buffered so piped input works too.
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
let muted = false;
rl._writeToOutput = (str) => {
  if (!muted) rl.output.write(str);
};
const lines = rl[Symbol.asyncIterator]();
async function ask(q, hidden = false) {
  process.stdout.write(q);
  muted = hidden;
  const { value } = await lines.next();
  muted = false;
  if (hidden) process.stdout.write("\n");
  return (value ?? "").toString();
}

class Client {
  cookie = "";
  csrf = "anonymous";
  async req(method, path, body) {
    const headers = { accept: "application/json" };
    if (this.cookie) headers.cookie = this.cookie;
    if (args["cf-token"]) headers["cf-access-jwt-assertion"] = args["cf-token"];
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["x-csrf-token"] = this.csrf;
    }
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const [pair] = c.split(";");
      if (/sfm_session=/.test(pair)) this.cookie = pair.endsWith("=") ? "" : pair;
    }
    const ct = res.headers.get("content-type") ?? "";
    const data = ct.includes("json") ? await res.json() : await res.arrayBuffer();
    return { status: res.status, data, headers: res.headers };
  }
  async login(username, password) {
    let r = await this.req("POST", "/api/auth/login", { username, password });
    if (r.status === 401 && r.data?.error?.code === "OTP_REQUIRED") {
      const otp = await ask(`  2-step code for ${username}: `);
      r = await this.req("POST", "/api/auth/login", { username, password, otp: otp.trim() });
    }
    if (r.status === 200) this.csrf = r.data.csrfToken;
    return r;
  }
  /**
   * Download links carry session-bound refs, not paths. A ref is not a
   * permission (DSM still decides), so the simplest way to get one for any
   * path is to record it as recently opened and read it back.
   */
  async refFor(path) {
    await this.req("POST", "/api/files/recents", { path });
    const r = await this.req("GET", "/api/files/recents");
    return r.data?.items?.find((i) => i.path === path)?.ref ?? "missing";
  }
  list(path) {
    return this.req("POST", "/api/files/list", { path });
  }
}

console.log(`\nApp: ${base}\n`);
const status = await new Client().req("GET", "/api/system/status");
record("App reachable and configured", status.status === 200 && status.data.configured, status.data?.issues?.join("; "));
record("DSM reachable from the container", status.data?.dsm?.reachable === true, status.data?.dsm?.error ?? "");
record("Anonymous status reveals no details", status.data?.limited === true && !status.data?.version && !status.data?.dsm?.apis);

// --- Failed login ------------------------------------------------------------
const anon = new Client();
const userA = await ask("Account A (has access to the restricted path) username: ");
const bad = await anon.login(userA, "definitely-not-the-password-" + Date.now());
record("Wrong password is rejected", bad.status === 401 && bad.data?.error?.code === "INVALID_CREDENTIALS", bad.data?.error?.code);
record("No session cookie after a failed login", !anon.cookie);

// --- Account A ---------------------------------------------------------------
const a = new Client();
const loginA = await a.login(userA, await ask(`Password for ${userA}: `, true));
record("Account A signs in", loginA.status === 200, loginA.data?.error?.code ?? "");
const bodyText = JSON.stringify(loginA.data);
record("Login response contains no DSM sid", !/"sid"/.test(bodyText));
const sharesA = await a.req("GET", "/api/files/shares");
record("Account A lists shared folders", sharesA.status === 200, `${sharesA.data?.items?.length ?? 0} shares: ${sharesA.data?.items?.map((s) => s.name).join(", ")}`);
const fullStatus = await a.req("GET", "/api/system/status");
for (const x of (fullStatus.data?.dsm?.apis ?? []).filter((x) => x.requiredNow)) record(`DSM exposes ${x.name}`, x.available, x.available ? `using v${x.usedVersion}, DSM max v${x.maxVersion}` : "");
const listA = await a.list(args["restricted-path"]);
record("Account A can open the restricted path", listA.status === 200, listA.data?.error?.code ?? `${listA.data?.total} items`);
const refA = args.file ? await a.refFor(args.file) : null;
if (args.file) {
  record("Download links don't contain the file name", !refA.includes(args.file.split("/").pop()));
  const dl = await a.req("GET", `/api/files/download?r=${encodeURIComponent(refA)}`);
  record("Account A downloads a permitted file", dl.status === 200 && dl.data.byteLength >= 0, `${dl.data.byteLength ?? "?"} bytes, ${dl.headers.get("content-disposition")}`);
  const ranged = await fetch(`${base}/api/files/download?r=${encodeURIComponent(refA)}`, { headers: { cookie: a.cookie, range: "bytes=0-0", ...(args["cf-token"] ? { "cf-access-jwt-assertion": args["cf-token"] } : {}) } });
  // Informational only: decides how phase 4 video seeking is built.
  console.log(`INFO  Range requests: ${ranged.status === 206 ? "supported by DSM (HTTP 206)" : `not honoured (HTTP ${ranged.status})`}`);
  await ranged.arrayBuffer().catch(() => {});
}
const trav = await a.list(args["restricted-path"] + "/../");
record("Path traversal is rejected", trav.status === 400);

// --- Account B ---------------------------------------------------------------
const b = new Client();
const userB = await ask("Account B (must NOT have access to the restricted path) username: ");
const loginB = await b.login(userB, await ask(`Password for ${userB}: `, true));
record("Account B signs in", loginB.status === 200, loginB.data?.error?.code ?? "");
const sharesB = await b.req("GET", "/api/files/shares");
record("Account B lists shared folders", sharesB.status === 200, `${sharesB.data?.items?.length ?? 0} shares: ${sharesB.data?.items?.map((s) => s.name).join(", ")}`);
const listB = await b.list(args["restricted-path"]);
record("Account B is DENIED the restricted path by DSM", listB.status === 403 || listB.status === 404, `HTTP ${listB.status} ${listB.data?.error?.code ?? ""}`);
if (args.file && args.file.startsWith(args["restricted-path"])) {
  const replay = await b.req("GET", `/api/files/download?r=${encodeURIComponent(refA)}`);
  record("Account B can't use Account A's download link", replay.status === 400, `HTTP ${replay.status}`);
  const dlB = await b.req("GET", `/api/files/download?r=${encodeURIComponent(await b.refFor(args.file))}`);
  record("Account B is DENIED downloading A's file by DSM", dlB.status === 403 || dlB.status === 404, `HTTP ${dlB.status}`);
  await b.req("POST", "/api/files/recents/clear", {});
}

// --- Session isolation & logout ------------------------------------------------
const swap = new Client();
swap.cookie = "__Host-sfm_session=forged-value";
const forged = await swap.req("GET", "/api/files/shares");
record("Forged session cookie is rejected", forged.status === 401);
const savedCookie = a.cookie;
const outA = await a.req("POST", "/api/auth/logout", {});
record("Account A logs out", outA.status === 200);
a.cookie = savedCookie; // replay the old cookie on purpose
const afterLogout = await a.req("GET", "/api/files/shares");
record("Old session is unusable after logout", afterLogout.status === 401);
await b.req("POST", "/api/auth/logout", {});

console.log(`\n${results.filter((r) => r.pass).length}/${results.length} checks passed.`);
console.log("Not covered by this script (check by hand): session expiry after the idle timeout; 2-step verification if neither account uses it.");
rl.close();
process.exit(results.every((r) => r.pass) ? 0 : 1);
