# Technical decisions

Short ADR-style log. Newest last.

### TD-001 Fastify over Express (2026-12-14)
Fastify 5: faster on low-power CPUs, first-class streaming replies, hooks model suits the layered auth/CSRF checks, maintained plugins for cookies, helmet, rate limiting and static files.

### TD-002 Server-side sessions, DSM sid never in the browser (2026-12-14)
Login uses `format=sid`; the sid and SynoToken are encrypted (AES-256-GCM, key via HKDF from `SESSION_SECRET`) in SQLite. Browser gets a random 256-bit id in an `HttpOnly; Secure; SameSite=Strict; __Host-` cookie, stored server-side only as SHA-256. Changing `SESSION_SECRET` invalidates all sessions (by design).

### TD-003 CSRF: layered (2026-12-14)
SameSite=Strict + mandatory custom header on all mutating requests (forces a CORS preflight we never grant) + Origin check + HMAC token bound to the session for authenticated mutations. No CORS is enabled at all.

### TD-004 Idle 30 min / absolute 12 h by default (2026-12-14)
Configurable. Expired sessions are logged out of DSM too (on access and by a 5-minute sweep).

### TD-005 SQLite via built-in `node:sqlite` + Drizzle sqlite-proxy (2026-12-14)
`better-sqlite3` needs a native compile on Alpine/arm64 (toolchain in the image build, slow on a DS223). Node 24's built-in `node:sqlite` removes the native dependency entirely. Drizzle ORM is kept for typed queries through its sqlite-proxy adapter. Migrations are plain numbered SQL files applied in a transaction at startup; `drizzle-kit` was dropped because its dev-only dependency chain had open advisories and we don't need code-generated migrations yet.

### TD-006 POST for all DSM calls (2026-12-14)
Credentials, sid and SynoToken travel in request bodies, never query strings, so they can't leak into DSM/proxy access logs. Needs live confirmation for `Download` (see TEST_RESULTS).

### TD-007 App-level brute-force limits tuned to fire before DSM auto-block (2026-12-14)
All DSM logins originate from the container IP, so DSM's per-IP auto-block would lock out every user. Per-client-IP rate limit (10/min) and per-account lockout (8 failures → 15 min) stop attacks earlier. OTP prompts don't count as failures.

### TD-008 Cloudflare Access as an optional edge gate, bound to the session (2026-12-14)
When `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` are set, every `/api` request must carry a valid Access JWT (RS256, issuer + audience checked, JWKS cached). The Access identity is stored with the app session; a change revokes the session. Access never substitutes for DSM login. `/healthz` stays open for Docker health checks.

### TD-009 Unauthenticated diagnostics endpoint (2026-12-14)
`/api/system/status` exposes only: configured yes/no, list of missing settings, DSM reachable yes/no with a generic reason, and which DSM API names/versions exist. No hostnames, IPs or secrets. Behind Cloudflare Access in production.

### TD-010 Downloads always `attachment` (2026-12-14)
Never render NAS content inline on the app origin (stored-XSS risk via uploaded HTML/SVG). Previews in phase 4 will use dedicated, type-checked endpoints with a sandboxing strategy (e.g. `Content-Security-Policy: sandbox`, image re-encoding or a separate origin).

### TD-011 Client-side "filter this folder" instead of search (2026-12-14)
Real search (`SYNO.FileStation.Search`) is asynchronous task-based on DSM and belongs in phase 3. The prototype offers an honest "Filter this folder" over loaded items.

### TD-012 Synology deployment fixes (2026-12-14)
Found on the first real DS223 deploy:
- `cpus`/`pids_limit` removed: DSM's kernel lacks CFS quota support ("NanoCPUs can not be set"). `cpu_shares` used instead.
- App data moved to a named volume: the bind-mounted `./data` was created root-owned and SQLite (uid 1000) couldn't open it.
- A container can't reach the NAS's own LAN IP (connect timeout, even with a DSM firewall allow rule), but can reach DSM via the bridge gateway. The compose network subnet is pinned (`10.223.0.0/24`) so `DSM_URL=http://10.223.0.1:5000` is stable across rebuilds. Chosen over host networking to keep network isolation.
- Rebuild over SSH must use `-p <Container Manager project name>`; otherwise the fixed `container_name` clashes and the old container keeps running.

### TD-013 No SynoToken for server-side DSM sessions (2026-12-14)
Live DS223 returned 119 on the first File Station call after a login that requested a SynoToken (token sent in POST body). Since our sessions are `format=sid`, server-to-server, and the sid never reaches a browser, DSM's cookie-CSRF token adds nothing; we stop requesting it. If a token is ever present it goes in `X-SYNO-TOKEN`. The fake DSM now reproduces the live behaviour, with a regression test.

### TD-014 Inline media viewer (2026-12-14)
Pictures, video and audio open in a full-screen viewer and stream from `/api/files/stream` (no full download first). Inline rendering is limited to an allow-list of non-scriptable types; the Content-Type comes from our table (never DSM or file bytes); responses carry `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff`. Range: DSM doesn't document Range for Download, so if DSM returns the full file the backend skips to the requested offset itself (one chunk in memory), keeping seeking working. HEIC/RAW are shown via DSM's large thumbnail. Thumbnails come from `SYNO.FileStation.Thumb` (DSM generates them; videos only get thumbnails in `photo`/home folders per Synology docs), cached privately in the browser for an hour with the file mtime in the URL, and capped at 4 concurrent DSM jobs.

### TD-015 File operations and uploads (2026-12-15)
- **Uploads are chunked and staged.** Cloudflare's free plan caps a request body at 100 MB, but `SYNO.FileStation.Upload` takes one request per file. The browser sends 32 MB chunks (`PUT /uploads/:id?offset=`); the server appends them to `DATA_DIR/uploads/<random id>` (rolled back on a failed chunk, so resend is safe), then streams the finished file to DSM in one multipart request with an exact `Content-Length`. Staging is wiped at start-up, stale uploads after 6 h. Alternatives rejected: piping chunks straight into one long DSM request (breaks on any network blip, can't resume); mounting the share (forbidden).
- Upload API pinned to v2 (plain multipart fields, `overwrite=true|false`); v3 changed the overwrite values and is less documented. `_sid` goes in the multipart body; on 119/106/101 the upload is retried with `_sid` in the query string (some DSM builds read it only there). Only that fallback puts the sid in a URL, and only on the container-to-NAS hop.
- Overwrite is never implicit: without it DSM fails with 1805/1003, which we surface as 409 and the UI offers "Replace".
- Copy/move/delete use DSM background tasks. The browser gets an opaque task id bound to its app session; DSM task ids stay server-side. In memory only (restart forgets tracking, DSM finishes the task).
- Nested DSM errors (e.g. Delete 900 with `errors:[{code:407}]`) map to the precise inner error (403/404/409).
- Favourites live in SQLite as `(username, path)` bookmarks. They never grant access: opening one is a normal DSM call. Recently opened files stay in the browser's localStorage (superseded by TD-017: now server-side).

### TD-016 Prebuilt bundle for NAS updates (2026-12-15)
Building from source on the DS223 stalled at `npm ci` (two installs in parallel on 2 GB RAM; the production install also pulled `better-sqlite3`, an optional peer of drizzle-orm left in the lockfile, and ran its native install script). A branch `nas-build` (main + `bundle/sfm-bundle.tar.gz`, force-pushed by `scripts/publish-nas-build.sh`) carries the prebuilt app (compiled backend + frontend + production deps installed with `--omit=peer --ignore-scripts`; the build fails if any `.node` add-on sneaks in, so the bundle is architecture-independent). `docker/Dockerfile.bundle` just extracts it onto `node:24-alpine`. Chosen over GHCR images (needs a classic `read:packages` token) and over CI-built releases (the account has no spare Actions minutes, so CI is now manual-only via `workflow_dispatch`); the branch works with the same fine-grained Contents:read token and one download. The source Dockerfile stays for CI and manual builds, now also with `--omit=peer --ignore-scripts`.

### TD-017 Privacy: no file names in URLs, logs or browser storage (2026-12-15)
Goal: nobody but the signed-in user can learn file or folder names, from any vantage point outside their session.
- **Folder location in history state, not the URL.** The SPA always shows `/browse`; the folder is `history.state.path`, so back/forward and reload work but names never reach browser history, history sync, autocomplete or the address bar. Cost: a folder can't be bookmarked by URL (favourites cover that). Old `/browse/<path>` links redirect to `/browse` without reading the path.
- **Session-bound refs in GET URLs.** URLs the browser must GET (download, stream, thumbnail, zip) carry `r=<ref>`: AES-256-GCM of the path under `HMAC(HKDF(SESSION_SECRET,"path-ref"), sessionId)`, IV = HMAC(key, path) (SIV-style, deterministic per session so thumbnails stay cacheable; different paths never share an IV). Refs are useless to another user, die at sign-out, and are re-validated with `validateDsmPath` after decryption. Server-side ticket tables were rejected (state, sweeping, extra round trip per thumbnail); client-side encryption was rejected (WebCrypto is async and `<img src>` is not).
- **Paths in POST bodies.** Folder listing became `POST /list`; favourite removal `POST /favourites/remove`.
- **Logs.** `disableRequestLogging` plus our own `onResponse` line with the route pattern only. Audit `file_op` detail is stored in SQLite but not printed. Upload log no longer prints the destination folder.
- **Recents server-side** (`recents` table, 12 per user), so names don't linger in a shared browser. Legacy `recent:*` localStorage keys are deleted on load.
- **Browser leftovers.** `Clear-Site-Data: "cache"` whenever the session cookie is cleared (sign-out, expiry, identity mismatch); session cookie no longer has `Max-Age`; `Referrer-Policy: no-referrer`; `X-Robots-Tag: noindex, nofollow, noarchive`.
- **Anonymous status** reduced to configured + reachable once setup is complete.

### TD-018 Maximum hardening behind Cloudflare (2026-12-15)
Harry was offered a private network (Tailscale, removes Cloudflare from the data path) and chose to keep Cloudflare Tunnel + Access, hardened. App side: the Access gate now covers every route but `/healthz` (static files included); `CF_ACCESS_ALLOWED_EMAILS` re-checks the identity in the app; production fails closed without Access (`ALLOW_WITHOUT_CF_ACCESS` escape hatch for LAN-only); media/thumbnails `no-store` by default (`MEDIA_BROWSER_CACHE`); defaults idle 15 min / absolute 8 h / audit 30 days; sessions keep no IP or user agent; "sign out everywhere"; `Permissions-Policy`. Ops side: `docs/HARDENING.md`. Tailscale stays the documented upgrade path if Cloudflare's visibility becomes unacceptable.

### TD-019 Password-locked folders with disguise names (2026-12-15)
Harry asked for folders that need a password to open, optionally shown under another name while locked, that stay unlocked until the page is reloaded.
- **What it is:** a per-user privacy screen inside this app, not a permission and not encryption. DSM still decides access; the folder is unchanged on the NAS. This keeps the "DSM is the only authority" rule: a lock can only hide or refuse, never grant.
- **Server-enforced, fail closed.** While locked, the real name and path never reach the browser: the item is replaced by an opaque placeholder (`locked:<id>`, disguise or real name, no dates/size). Listings, search results, favourites and recents drop everything inside; list/download/stream/thumb/zip/rename/copy/delete/new folder/upload/search refuse with `423 LOCKED` at or inside a locked folder (zips, copies and deletes also when the source *contains* one). Paths are compared case- and Unicode-insensitively so variants can't slip past. Search drops the locked folder itself too (showing the disguise for a match on the real name would give it away).
- **Unlock state** is in server memory, per app session. "Until the page is refreshed" is implemented by the browser calling `POST /locks/lock-all` on every page load before anything is listed (if that call fails twice, the app shows the sign-in screen rather than continue). Also cleared on sign-out, restart, or "Lock"/"Lock all". Header- or ref-carried unlock tokens were rejected: `<img>`/download URLs can't carry headers, and tokens inside refs would survive in the download list.
- **Browser history:** folders inside an unlocked lock are stored in `history.state` as a random key into an in-memory map, so after a reload they can't be reopened or their names shown; normal folders keep the plain path (reload keeps your place).
- **Storage:** `folder_locks` row per lock. Path and disguise are AES-256-GCM encrypted (AAD binds them to user + lock id) with a random key in `DATA_DIR/folder-locks.key` (mode 600), separate from `SESSION_SECRET` so rotating the secret doesn't silently drop locks. If a row can't be decrypted, that user's listings fail instead of showing the folder. Passwords: scrypt (N=2^15, r=8, 32 MiB), constant-time compare; 5 wrong tries per account → 15 min wait; min 4 characters. Changing or removing a lock needs the current password.
- **Moves:** a rename carries the lock to the new name; moving a folder that is or contains a lock is refused (the lock is tied to the location, and a half-finished DSM move would leave it unprotected). A finished delete drops locks inside it. Recently opened files inside a folder are forgotten when it is locked and never recorded inside one; audit details for paths in locked areas are written as "(locked folder)".
- **Limits (documented to Harry):** renaming/moving the folder outside this app (DSM, SMB) loses the lock; a disguised folder still shows a padlock (needed so you know to click it) and sorts by its real name within a page.

### TD-020 Single click opens (2026-12-15)
Harry asked for one click to open a folder, with right click or Shift click to select. One click now opens folders and anything the viewer can show (pictures, video, audio); Shift/Ctrl/Cmd click toggles selection; right click selects and opens the menu; checkboxes still select. Other files (documents, archives) still select on one click and download on a double click, so a stray click never downloads a file. The second click of a double click is ignored (`detail > 1`) so a habitual double click doesn't open a folder and then whatever lands under the cursor. Shift-click range selection was dropped (Shift is now "add to selection").

### TD-021 Home screen icon (2026-12-15)
`manifest.webmanifest` (standalone, name "Files"), `apple-touch-icon.png` (180), 192/512 PNGs (512 also maskable; artwork kept inside the safe zone), and `icon.svg`. The manifest link uses `crossorigin="use-credentials"` so the fetch carries the Cloudflare Access cookie. The name stays the generic "Files" so the home screen doesn't reveal what the app is for. No service worker (nothing is cached offline).

### TD-022 Encrypted folders (2026-12-15)
Harry asked for real encryption for locked folders. A locked folder can now be converted so its contents are stored encrypted on the NAS; DSM, File Station, SMB and backups then see only opaque files.
- **Layout on the NAS (format v1, `backend/src/vault/format.ts`).** In the folder itself: `.sfm-vault` (scrypt N=2^15 r=8 salt + random 256-bit folder key wrapped with AES-256-GCM under the password), `.sfm-index-a`/`-b` (the encrypted index of names, folders, sizes, dates and SHA-256 hashes; two generation slots so a crash while saving never loses the last good copy; key = HKDF(FK, "sfm-index-v1")), and one `<24 random hex>.sfm` per file, flat. Each file: "SFMENC01" + 16-byte nonce, then 64 KiB chunks sealed with AES-256-GCM under HKDF(FK, nonce); the chunk counter and a final flag are in the IV/AAD, so truncation, reordering and chunk swapping fail. Chunks are independent, so byte ranges (video seeking) decrypt without reading the whole file. What still leaks: the number of files and their approximate sizes, and when they change.
- **Why app-side and not DSM's encrypted shared folders:** DSM encryption is per shared folder, admin-managed, and mounted plaintext to every user with access once unlocked; Harry wanted one folder, per user, under his own password, working through this app. Keeping everything in DSM files (no NAS mounts, no DB copy of the data) keeps the "DSM is the only authority" rule: every read and write is still a File Station call with the user's own session.
- **Keys.** The folder key exists only in server memory, in the unlock entry of that app session; it is zeroed on lock, lock-all (every page load), sign-out and expiry. Long operations copy the key at the start and refuse an all-zero key, and an index is only written after checking it opens again, so a lock in the middle of an operation can't seal data under a wiped key. Changing the lock password re-wraps the key; files are not re-encrypted.
- **Two-step conversion, nothing deleted until verified.** Step 1 makes encrypted copies next to the originals and leaves them alone (resumable; files changed meanwhile are redone). Step 2 re-runs step 1 for anything new, decrypts every copy and checks its SHA-256 against the original, refuses if any original is unverified or changed since, and only then deletes the originals (and empty folders). Cancel deletes the copies. Decrypt writes every file back, checks it, then removes the encrypted files; the folder stays locked by password.
- **Inside an encrypted folder** the app lists, opens, streams, thumbnails (images ≤8 MB), downloads, searches, uploads into, makes folders, renames and deletes. Copy/move into or out of it and zip downloads are refused for now (409/400) rather than half-implemented.
- **Upload staging encrypted.** Upload chunks staged in `/data/uploads` are now AES-256-CTR encrypted with a per-upload key held in memory only, so plaintext never sits on disk on the way into an encrypted folder (applies to all uploads).
- **Recovery without the app:** `scripts/decrypt-vault.mjs` (Node.js only, no dependencies) decrypts a folder with its password into a new folder. Tested against the app's output.
- **Limits told to Harry:** forgotten password = data gone (no reset, no back door; the lock reset command can't help). Originals deleted in step 2 go to DSM's Recycle Bin if it is on, and snapshots/backups made earlier keep plaintext. The DS223's Realtek RTD1619B has ARMv8 AES instructions, but File Station round trips and 2 GB RAM make conversion of large folders slow; encryption is streamed (one 64 KiB chunk at a time), so memory stays flat.

### TD-023 Panic button (2026-12-15)
One tap (eye-off button in the top bar) or Esc three times within a second. The browser blanks the page first, clears its query cache, `localStorage` and `sessionStorage`, replaces the history entry, then calls `POST /api/auth/panic` (keepalive, 4 s cap) and leaves for `about:blank`. The server locks every folder in every session of the account (zeroing folder keys), tells running encryption jobs to stop before their next file, ends every app and DSM session of the account, and answers `Clear-Site-Data: "cache", "cookies", "storage"`, which also drops the Cloudflare Access cookie so the next visit starts at the Access login. No confirmation step: a panic button that asks first isn't one. If the network is down the page is still wiped and the server sessions expire on their idle timer.

### TD-024 PDF, text and audio playlist previews (2026-12-15)
- **PDF** is drawn by pdf.js (pdfjs-dist 6, loaded only when a PDF is opened) onto canvases, pages rendered as they scroll into view and freed when far away. Annotations (links included), XFA forms and scripting are never rendered, WebAssembly is off (no CSP change), and nothing from the file becomes DOM. The browser's own PDF viewer was rejected: it renders on our origin and doesn't work inline on Android.
- **Text and code** (txt, md, json, csv, logs, source files, svg as source…) show the first 512 KB as plain text in a `<pre>` (React escapes it; Markdown and HTML are never rendered), with a wrap toggle.
- `/stream` serves these document types as `application/octet-stream` + `Content-Disposition: attachment` + `nosniff` + sandbox CSP, so the bytes reach only the app's own fetch; opening the URL directly downloads it. Unknown types are still refused.
- **Audio playlist:** the folder's songs play one after another; a track list under the player jumps to any song; with Slideshow on it wraps back to the first. No Media Session metadata, so song names don't appear on a phone's lock screen.

### TD-025 Storage dashboard (2026-12-15)
"Storage" in the side menu. Free/total space per volume comes from `list_share` with `volume_status` (shares on the same volume are grouped). Folder sizes use DSM's `SYNO.FileStation.DirSize`, started by the user and run one folder at a time (DirSize walks the disk, which is slow and noisy on a DS223); locked folders are never measured, so their size isn't revealed. Biggest files use `SYNO.FileStation.Search` with `filetype=file` and `size_from`; results pass through the same lock filter as search (nothing inside or at a locked folder, no encrypted-folder internals). Inside an unlocked encrypted folder sizes come from its index; big-file search there is skipped. All calls use the caller's own DSM session, task ids are session-bound, nothing is stored.

### TD-026 Robust encryption of large files (2026-12-15)
On the DS223, step 1 failed on a 7.7 GB photo/video folder with `UND_ERR_RES_CONTENT_LENGTH_MISMATCH`: the download from DSM was piped straight into the upload back to DSM, the download stalled while DSM took in the upload, and DSM dropped it. Now each file is encrypted into a private temp file under `DATA_DIR/vault-tmp` (ciphertext only, mode 600, wiped at start-up), checked for the exact expected length, then uploaded from disk; decrypting likewise fetches the encrypted copy to a temp file first. Each file gets 3 attempts; files that still fail are reported ("N files couldn't be encrypted… press Resume") and step 2 isn't offered until they succeed. A failed upload's partial copy is deleted, finished copies are saved to the index even when the run stops, and unreferenced copies from interrupted runs are removed at the start of each pass. Needs free space in `/data` for the largest single file.

### TD-027 Phone layout: no page zoom, no sideways scrolling (2026-12-15)
Harry asked that zooming and sideways scrolling be impossible on a phone, including by accident. The app now behaves like a native app:
- **Zoom:** the viewport tag sets `maximum-scale=1, user-scalable=no` (respected by Android and by the home-screen app); `touch-action: pan-x pan-y` on `<html>` removes pinch and double-tap zoom in iOS Safari, which ignores `user-scalable=no`; `lib/mobile.ts` also cancels Safari's `gesture*` events and two-finger `touchmove`s. One-finger gestures are untouched, so scrolling and the viewer's swipe still work. Trade-off: photos can't be pinch-zoomed in the viewer either (PDFs keep their +/− buttons). Text fields are at least 16px on touch screens so iOS never zooms in when one is focused.
- **Sideways scroll:** `overflow-x: clip` on `<html>` and `<body>` (a stray wide element can no longer make the page pan), `overscroll-behavior: none` (no rubber-banding, swipe-back or pull-to-refresh, which would reload the page and relock folders), and `contain` on inner scroll areas.
- **Phone header:** a back button and only the current folder name instead of the breadcrumb trail, a search button that opens the filter box across the header (the box was hidden on phones before), one list/grid toggle, Refresh hidden (lists refresh when the app comes back to the front). Grid shows two columns on phones.
- **Home-screen app:** `viewport-fit=cover` was already set, so content, the side menu, dialogs, the viewer and the activity panel now keep clear of the notch and home indicator with `env(safe-area-inset-*)`; dialogs use `dvh` so the keyboard doesn't push them off screen.
