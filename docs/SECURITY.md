# Security model

## Threats considered

| Threat | Control |
|---|---|
| Stolen DSM password via the app | Password is forwarded once to DSM over POST and never logged (pino redaction + tests). It is stored only if the user sets up a passkey, and then only encrypted under a key derived from the passkey's PRF output plus `SESSION_SECRET`; the PRF output is never stored, so the database (even with the `.env`) can't be opened without the passkey (TD-031). |
| Passkey sign-in | WebAuthn with user verification required (Face ID / Touch ID / PIN), origin and RP ID pinned to `PUBLIC_ORIGIN`, single-use 2-minute challenges, discoverable credentials (no account names revealed), passkeys whose provider has no PRF (e.g. Bitwarden on iOS) use a non-extractable WebCrypto key held by that one browser instead, which is weaker than PRF and works only in that browser (TD-033), plus a 4-6 digit PIN (never stored, stretched with scrypt and mixed into the key); such passkeys need password + code again after 30 days unused. Any passkey is deleted after 5 wrong-key unlocks in a row. DSM still does the sign-in, with the user's own password and a DSM trusted-device token that DSM issued, checks and can revoke. A DSM password change makes the passkey's copy stale; it is deleted on next use. Passkey sign-ins are in the audit log (`login`, detail `passkey`), set-up and removal as `passkey_added` / `passkey_removed`. |
| Session hijack via XSS | Cookie is `HttpOnly`; strict CSP (`script-src 'self'`, no inline scripts); React escapes output; downloads are always `attachment` + `nosniff`. |
| DSM sid exposure | sid/SynoToken never sent to the browser; encrypted at rest; sent to DSM only in POST bodies. |
| CSRF | SameSite=Strict, mandatory custom header, Origin check, session-bound HMAC token. No CORS. |
| Brute force | Per-IP rate limit on login, per-account lockout, both tripping before DSM auto-block. |
| Privilege escalation / IDOR | No app-side permission logic: every file call uses the caller's own sid; DSM decides. The app never holds an admin session. |
| Path traversal | Paths must be absolute, start with a share, contain no `.`/`..`/empty segments, backslashes or control characters; normalised to NFC; rejected before DSM. |
| Bypassing Cloudflare Access (e.g. LAN or tunnel misconfig) | Optional backend JWT verification with issuer + audience; Access identity bound to the session. |
| Header injection via file names | `Content-Disposition` built from a sanitised ASCII fallback + RFC 5987 encoding (tested with CR/LF/quotes). |
| Container compromise blast radius | Runs as `node` (uid 1000), read-only root FS, `cap_drop: ALL`, `no-new-privileges`, memory limit, no NAS volumes mounted. |
| Expired/revoked DSM sessions | DSM 106/107/119/150 end the app session immediately. |
| Destructive operations (delete/move/overwrite) | Every write is a DSM call with the user's own sid, so DSM's ACLs apply; CSRF token required; shared-folder roots can't be renamed/moved/deleted from the app; overwrite only on explicit "Replace"; delete asks for confirmation and mentions DSM's Recycle Bin; every write is in the audit log (`file_op`). |
| Upload abuse | Size limit (`UPLOAD_MAX_BYTES`), free-space check, ≤8 active uploads per session, chunk ≤64 MB with exact declared length, strict offsets, staging files `0600` with random names, never served back, wiped on start-up and after 6 h. Upload/task ids are bound to the session that created them. |
| File/folder names leaking outside the signed-in session | The address bar always shows `/browse`; the current folder lives in the tab's history state, never the URL (so not in browser history, sync or autocomplete). GET URLs carry session-bound encrypted refs, never paths; listings and other path-carrying requests are POST bodies. Request logs record the route pattern only (Fastify's URL logging is off); `file_op` details go to the admin-only audit table, not stdout. Recently opened files are stored per user on the server, not in browser storage. Sign-out and session expiry send `Clear-Site-Data: "cache"`; cached thumbnails are keyed by session-bound URLs, so another account on the same browser can't be served them. `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`. |
| Anonymous reconnaissance | Before sign-in, every file route answers the same `401 Please sign in.` (checked before any input validation, so a path's existence or shape isn't revealed). `/api/system/status` tells an anonymous caller only whether the app is configured and DSM is reachable. Session cookie is a browser-session cookie (no `Max-Age`). |
| Reaching the container without Cloudflare (LAN, tunnel misconfiguration) | With Access configured, every request but `/healthz` needs a valid Access JWT (issuer, audience, RS256), so not even the sign-in page is served. Optional `CF_ACCESS_ALLOWED_EMAILS` allow-list checked by the app. Production refuses sign-in without Access unless `ALLOW_WITHOUT_CF_ACCESS=true`. |
| Session left open elsewhere | 15-minute idle and 8-hour absolute limits by default; browser-session cookie; "Sign out everywhere" ends all of an account's sessions. A running encryption job keeps its DSM sign-in (server-side only) until it finishes, then signs it out; "Sign out everywhere" and panic end it at once (TD-030). |
| Someone walks up while files are on screen | Panic button (top bar, or Esc three times): blanks the page at once, locks every folder in every session, ends all sessions (DSM too) and clears the site's cache, cookies (Cloudflare Access included) and storage. It also withdraws passkey sign-in from every device: each one must sign in with password + 2-step code before its passkey works again (TD-032). |
| Malicious PDFs or text files | Rendered by the app itself: pdf.js on a canvas with annotations, forms, scripting and WebAssembly off; text as plain text in `<pre>`. The stream route sends them as `application/octet-stream` attachments with a sandbox CSP, so they never render on the app's origin. |
| Malicious Office files, books, zips and Markdown | Parsed in the browser into plain data and drawn with React, never inserted as HTML; tag allow-list for EPUB; XML document types refused; decompression capped by real output; only raster pictures recognised by their bytes; nothing remote is loaded; formulas and macros never run; links only http(s)/mailto without referrer. A reader that fails shows an error instead of breaking the app. HEIC is decoded in a worker without WebAssembly or eval (TD-039). |
| Secret rotation | Changing `SESSION_SECRET` invalidates all sessions safely (decrypt fails → treated as expired). |

## Audit log

`audit_events` records: login success/failure (with reason code), logout, file operations (`file_op`: create folder, rename, copy, move, delete, upload, cancel, with paths; paths are kept in the table only, never written to stdout), session expiry, access denied (method + route + DSM code), CSRF rejection, rate limiting, Access identity mismatch. It never stores passwords, OTPs, sids, tokens or cookie values. Retained `AUDIT_RETENTION_DAYS` (default 30).

## Signed-in devices
Each app session keeps a coarse device label (for example "iPhone · Safari · passkey") taken from the browser's User-Agent at sign-in, for the Signed-in devices list. It is stored encrypted with the same key as the DSM session; no IP address or full User-Agent is kept. Sessions are named to the browser by a SHA-256 of the session id, so the list never exposes a usable session id. Only the account's own sessions are listed or can be ended (TD-034).

## Known limitations (prototype)

- DSM Secure SignIn approve-sign-in / passkeys are not available through the documented API; TOTP is.
- Trusted-device 2FA skip is not implemented (users enter a code each login when 2FA is on).
- `/api/system/status` is unauthenticated (for the sign-in and setup screens). Once configured it only reveals "configured" and "DSM reachable" to anonymous callers. Keep the app behind Cloudflare Access.
- Cloudflare terminates TLS, so Cloudflare can technically see traffic, including file names in request bodies. Refs keep names out of URLs, which is what Cloudflare analytics and logs record.
- The browser's own download list shows a downloaded file's name (unavoidable); its source URL is an opaque, expired-after-sign-out ref.
- Account lockout is in memory and resets on container restart; the per-IP limiter is also in memory. Acceptable for a single-instance home deployment.
- Lockout keyed by username can be used to lock a known user out for 15 minutes (accepted trade-off; Cloudflare Access in front limits who can try).

- Folder locks (v0.3.0) hide folders inside this app only. On their own they are not encryption and not a permission: DSM, File Station and SMB show the folder normally, and anyone with the DSM password can read it elsewhere. Renaming or moving a locked folder outside this app drops its lock.
- Encrypted folders (v0.4.0) protect contents on the NAS: DSM, SMB and backups see only `<random>.sfm` files, but the number of files, their approximate sizes and change times still show. Anyone who can delete files in the share can still delete them. The folder key sits in the container's memory while unlocked; someone with root on the NAS at that moment could read it. Plaintext originals deleted in step 2 go to the Recycle Bin if it is on, and earlier snapshots/backups keep them. A forgotten password means the files are lost.

## Operational guidance

- Follow `docs/HARDENING.md` (Cloudflare Access policy, cookie binding, tunnel hostnames, DSM and router).
- Always set `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` and `CF_ACCESS_ALLOWED_EMAILS` in production.
- Keep `COOKIE_SECURE=true` (default) behind Cloudflare.
- Bind the container port to `127.0.0.1` (default) unless cloudflared runs elsewhere on your LAN.
- Prefer verifying DSM's certificate (`DSM_CA_FILE`); `http://10.223.0.1:5000` (the pinned Docker gateway, i.e. the NAS) is acceptable because traffic never leaves the NAS.
- Never allow-list the container IP in DSM auto-block.
- Run `npm audit --omit=dev` before each release (CI does this).

## Reporting

This is a private project. Record findings in GitHub issues on the private repository.
