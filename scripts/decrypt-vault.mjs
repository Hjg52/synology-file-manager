#!/usr/bin/env node
// Recover an encrypted folder without the app.
//
// Reads an encrypted folder (the .sfm-vault key file, the .sfm-index-a/-b
// index and the <id>.sfm files) and writes the decrypted files, with their
// original names and folders, into a new output folder. Needs only Node.js
// (18 or later) and the folder's password. Nothing in the encrypted folder is
// changed.
//
// On the NAS over SSH (Node.js is in Container Manager's image, or install the
// Node.js package from Package Center):
//   sudo docker run --rm -it -v /volume1:/volume1 node:24-alpine \
//     node /volume1/docker/synology-file-manager/scripts/decrypt-vault.mjs \
//     "/volume1/home/Private" "/volume1/home/Private (decrypted)"
//
// Or on any computer, after copying the encrypted folder there:
//   node decrypt-vault.mjs <encrypted folder> <output folder>
//
// The password is asked for without echoing. For automation it can come from
// the SFM_PASSWORD environment variable instead.
//
// File format: see backend/src/vault/format.ts (version 1).

import { createDecipheriv, createHash, hkdfSync, scrypt as scryptCb } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, utimesSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { stdin, stdout, stderr, argv, env, exit } from "node:process";

const MAGIC = Buffer.from("SFMENC01", "ascii");
const HEADER_LEN = MAGIC.length + 16;
const CHUNK = 64 * 1024;
const TAG = 16;

function die(msg) {
  stderr.write(`\n${msg}\n`);
  exit(1);
}

function askPassword() {
  if (env.SFM_PASSWORD) return Promise.resolve(env.SFM_PASSWORD);
  if (!stdin.isTTY) die("Run this in a terminal (or set SFM_PASSWORD).");
  return new Promise((res) => {
    stdout.write("Folder password: ");
    stdin.setRawMode(true);
    stdin.resume();
    let pw = "";
    stdin.on("data", (b) => {
      for (const ch of b.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdout.write("\n");
          return res(pw);
        }
        if (ch === "\u0003") die("Cancelled.");
        if (ch === "\u007f" || ch === "\b") pw = pw.slice(0, -1);
        else pw += ch;
      }
    });
  });
}

const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};

async function main() {
  const [src, out] = argv.slice(2);
  if (!src || !out) die("Usage: node decrypt-vault.mjs <encrypted folder> <output folder>");
  const header = JSON.parse(readFileSync(join(src, ".sfm-vault"), "utf8"));
  if (header.format !== "sfm-vault" || header.v !== 1) die("Not a version 1 encrypted folder.");
  if (existsSync(out)) die(`The output folder already exists: ${out}`);

  const password = await askPassword();
  const { N, r, p, salt } = header.kdf;
  const kek = await new Promise((res, rej) =>
    scryptCb(password.normalize("NFC"), Buffer.from(salt, "base64url"), 32, { N, r, p, maxmem: 128 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))),
  );
  const wrapped = Buffer.from(header.key, "base64url");
  let fk;
  try {
    const d = createDecipheriv("aes-256-gcm", kek, wrapped.subarray(0, 12));
    d.setAAD(Buffer.from(`sfm-vault-key-v1:${header.id}`));
    d.setAuthTag(wrapped.subarray(wrapped.length - 16));
    fk = Buffer.concat([d.update(wrapped.subarray(12, wrapped.length - 16)), d.final()]);
  } catch {
    die("Wrong password.");
  }

  const indexKey = Buffer.from(hkdfSync("sha256", fk, Buffer.alloc(0), Buffer.from("sfm-index-v1"), 32));
  let idx = null;
  for (const slot of [".sfm-index-a", ".sfm-index-b"]) {
    const f = join(src, slot);
    if (!existsSync(f)) continue;
    const data = readFileSync(f);
    try {
      if (data.subarray(0, 8).toString("ascii") !== "SFMIDX01") continue;
      const d = createDecipheriv("aes-256-gcm", indexKey, data.subarray(8, 20));
      d.setAAD(Buffer.from(`sfm-index-v1:${header.id}`));
      d.setAuthTag(data.subarray(data.length - 16));
      const cand = JSON.parse(Buffer.concat([d.update(data.subarray(20, data.length - 16)), d.final()]).toString("utf8"));
      if (!idx || cand.gen > idx.gen) idx = cand;
    } catch {
      stderr.write(`(${slot} is damaged; using the other copy)\n`);
    }
  }
  if (!idx) die("The index can't be read with this password (both copies damaged?).");

  const root = resolve(out);
  const safe = (rel) => {
    const p = resolve(root, ...rel.split("/"));
    if (p !== root && !p.startsWith(root + sep)) die(`Refusing an unsafe path in the index: ${rel}`);
    return p;
  };
  mkdirSync(root, { recursive: true });
  for (const e of idx.entries.filter((x) => x.dir)) mkdirSync(safe(e.path), { recursive: true });

  const files = idx.entries.filter((x) => !x.dir);
  let ok = 0;
  let bad = 0;
  for (const e of files) {
    const target = safe(e.path);
    mkdirSync(dirname(target), { recursive: true });
    try {
      await decryptFile(join(src, `${e.id}.sfm`), target, fk, e.size ?? 0, e.sha256);
      if (e.mtime) utimesSync(target, e.mtime, e.mtime);
      ok++;
    } catch (err) {
      bad++;
      stderr.write(`FAILED ${e.path}: ${err.message}\n`);
    }
    stdout.write(`\r${ok + bad} of ${files.length} files`);
  }
  stdout.write(`\nDone: ${ok} decrypted${bad ? `, ${bad} failed` : ""}, into ${root}\n`);
  fk.fill(0);
  if (bad) exit(2);
}

async function decryptFile(src, dest, fk, size, sha256) {
  const total = Math.max(1, Math.ceil(size / CHUNK));
  const out = createWriteStream(dest, { flags: "wx", mode: 0o600 });
  const hash = createHash("sha256");
  let header = null;
  let key = null;
  let pending = Buffer.alloc(0);
  let i = 0;
  const open = (sealed) => {
    if (i >= total) throw new Error("file is longer than expected");
    const final = i === total - 1;
    const d = createDecipheriv("aes-256-gcm", key, Buffer.concat([Buffer.alloc(4), u64(i)]));
    d.setAAD(Buffer.concat([header, u64(i), Buffer.from([final ? 1 : 0])]));
    d.setAuthTag(sealed.subarray(sealed.length - TAG));
    const plain = Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
    i++;
    hash.update(plain);
    return plain;
  };
  const write = (b) => new Promise((res, rej) => (out.write(b) ? res() : out.once("drain", res), out.once("error", rej)));
  try {
    for await (const data of createReadStream(src)) {
      pending = pending.length ? Buffer.concat([pending, data]) : data;
      if (!header) {
        if (pending.length < HEADER_LEN) continue;
        header = Buffer.from(pending.subarray(0, HEADER_LEN));
        if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an encrypted file");
        key = Buffer.from(hkdfSync("sha256", fk, header.subarray(MAGIC.length), Buffer.from("sfm-file-v1"), 32));
        pending = pending.subarray(HEADER_LEN);
      }
      while (pending.length > CHUNK + TAG) {
        await write(open(pending.subarray(0, CHUNK + TAG)));
        pending = pending.subarray(CHUNK + TAG);
      }
    }
    if (!header) throw new Error("file is empty or cut short");
    await write(open(pending));
    if (i !== total) throw new Error("file is cut short");
    if (sha256 && hash.digest("hex") !== sha256) throw new Error("content doesn't match the recorded checksum");
  } catch (err) {
    out.destroy();
    throw new Error(err.message.includes("auth") ? "damaged or wrong key" : err.message);
  }
  await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
}

main().catch((e) => die(e.message));
