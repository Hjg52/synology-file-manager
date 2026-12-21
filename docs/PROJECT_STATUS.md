# Project status

_Last updated: 2026-12-21 (v0.12.0)_

## Where we are
Live on the DS223 behind Cloudflare Tunnel + Access since 2026-12-14 (sign-in, browsing, downloads, media). v0.2.0 adds the file-manager features below; they pass automated tests against the fake DSM and a browser walkthrough, but **have not yet been exercised on the real NAS**.

## Working
- Sign in with DSM account (password + TOTP), sign out, session expiry. Cloudflare Access JWT verified.
- Browse shared folders (list/grid, sort, filter, breadcrumbs, keyboard nav, properties), streamed download.
- Media: thumbnails, picture viewer, video/audio streaming with seeking, loop, slideshow.
- v0.2.0: upload (chunked, resumable, drag-and-drop, conflict → Replace), new folder, rename, copy/move/delete with progress and cancel, zip download, recursive DSM search, multi-select (Ctrl/Shift/checkboxes, Ctrl+A) with a selection toolbar, Delete/F2 shortcuts, favourites and recently opened files (server, per user).
- v0.2.1 privacy hardening (see `docs/SECURITY_REVIEW_2026-12-15.md`): no file or folder names in URLs, browser history, server logs or browser storage; session-bound download links; recents stored per user on the server; cache cleared on sign-out; anonymous status reduced to configured/reachable. Round 2 (same version): Access token required for every route incl. the sign-in page, `CF_ACCESS_ALLOWED_EMAILS`, production fails closed without Access, no media caching, 15 min / 8 h sessions, 30-day audit, sign out everywhere. Ops checklist: `docs/HARDENING.md`.
- v0.3.0: password-locked folders with an optional disguise name, unlocked until the page is reloaded (TD-019); one click opens folders and media, Shift/Ctrl/right click selects (TD-020); home screen icon and web app manifest (TD-021).
- v0.4.0: encrypted folders (TD-022): a locked folder can be converted in two verified steps so its files are stored AES-256-GCM encrypted on the NAS; browse, view, stream, upload, rename, delete and search inside it; decrypt back; standalone recovery script `scripts/decrypt-vault.mjs`. Upload staging is now encrypted at rest.
- v0.5.0: panic button (TD-023), PDF/text previews and audio playlists (TD-024), storage dashboard (TD-025).
- v0.12.0 (TD-043): pinch zoom for photos and videos inside the viewer (the page still never zooms), and slideshows of picked photos and videos with autoplay and an optional loop. Checked in Chromium with touch input at 320, 375 and 1280 px, in plain and encrypted folders, against the fake DSM; **not yet on a real iPhone or the NAS**. On the iPhone, check pinching a playing video, and that videos later in a slideshow have sound.
- v0.10.0 (TD-041): one-click restore that recreates missing folders and never overwrites, "Restore all", an optional auto-empty timer for Recently deleted (off by default, runs while signed in), and batch rename with a live preview that skips taken names. Tested against the fake DSM; not yet on the real NAS. Check there that "deleted" dates in Recently deleted are right before switching the timer on.
- v0.9.1 (TD-040): duplicate finder. Lists groups of identical files in a chosen folder (same size, then the NAS's MD5), leaves out locked and encrypted folders, deletes only what is picked and always keeps a copy. Tested against the fake DSM and in Chromium; not yet on the real NAS (how fast the DS223 hashes, and how DSM's Search copes with a very large folder, are unknown).
- v0.9.0 (TD-039): text editor for plain text files up to 1 MB (Edit in the text preview). Saves through the upload path, asks before replacing a file that changed on the NAS, keeps line endings and encoding, works inside unlocked and encrypted folders. Also fixes uploads landing unencrypted in an encrypted folder that was locked while they ran. Tested against the fake DSM and in Chromium; not yet on the real NAS or an iPhone.
- v0.8.0 (TD-038): interaction polish. Properties and download unfold inside the row, one-hand phone layout (New button and selection toolbar at the bottom, menus as bottom sheets), 40-44px touch targets, sorting in grid view, instant favourites with rollback, deletions dimmed until the NAS confirms, next pages load while scrolling, error and slow-loading states. Fixes: a double click could download the file above the one clicked; unlocking a folder again after "Lock all" jumped to the top. Checked in Chromium at 320, 375, 820 and 1280 px against the fake DSM; not yet on a real iPhone or the NAS.
- v0.7.2 (TD-037): multi-file uploads no longer go strictly two at a time. How many files send at once adapts to size (2 large files, up to 12 small ones), chunk requests are shared fairly across files, a file frees its place once its data has arrived (not after the NAS has saved it), and the NAS saves up to 4 small or 2 large files at once. Unit-tested; not yet on the real NAS.
- v0.7.1 (TD-036): fixes random "Invalid Cloudflare Access token" errors during multi-file uploads. Access signing keys are refreshed in the background every 5 min, a failed refresh keeps the last good keys (up to 24 h), and when no keys can be fetched the app answers 503 `EDGE_UNAVAILABLE` (retried by the upload, shown as "connection problem, retrying…") instead of "invalid token". Tested with unit tests (failing, hanging and rotated key endpoints); not yet on the real NAS.
- v0.7.0 (TD-035): faster, safer transfers. Uploads: 8 MiB chunks sent 3 at a time, any order; SHA-256 per chunk; gzip for compressible file types; automatic retries with backoff and offline wait; resume after Retry, reload or re-sign-in (only missing chunks sent); push to DSM retried; stored copy verified with DSM's MD5 (`UPLOAD_VERIFY`); speed and time left shown. Downloads: resumable with ETag/Last-Modified + If-Range, Range for encrypted folders too. App files pre-compressed (brotli/gzip); index.html no longer cached for an hour. Tested against the fake DSM and in Chromium (throttled and offline); DSM's MD5 API not yet tried on the real NAS (falls back to a size check if it fails).
- v0.8.1 (TD-035): duplicate names are found before an upload starts, with a choice of Replace or Add as well (saved as name-1, name-2, …) before any data is sent. Automated tests and a browser walkthrough against the fake DSM; not yet on the real NAS.
- v0.6.4 (TD-034): signed-in devices list with per-device sign out; "Lock now" relocks the folder on all your devices; Recently deleted (DSM Recycle Bin: restore / delete for good), with locked folders' deleted files kept hidden; PIN confirm box no longer loses focus on iPhone.
- v0.6.3: the page reloads itself once when the server reports a newer version (home-screen apps kept running old code after NAS updates).
- v0.6.2: Bitwarden (no-PRF) passkeys work via a browser-held non-extractable key plus a PIN, this device only (TD-033); 5 wrong unlocks delete a passkey; browser-key passkeys need password + code after 30 days unused; clearer error names the passkey provider.
- v0.6.1: panic button withdraws passkey sign-in on every device until it signs in with password + code again (TD-032).
- v0.6.0: passkey sign-in (TD-031): Face ID / Touch ID / PIN instead of password + 2-step code; DSM trusted-device token skips the code; NAS password kept only encrypted under the passkey's PRF output. Tested with a software authenticator and Chromium's virtual authenticator against the fake DSM; not yet on the real NAS or an iPhone.
- v0.5.2: encryption keeps running after the browser closes or times out (TD-030). The job keeps its own DSM sign-in until it ends, then signs it out; panic and sign out everywhere still stop it at once.
- v0.5.1: phone layout (TD-027): page can't be zoomed or scrolled sideways, back button + current folder name, search on phones, two-column grid, safe-area insets for the home-screen app. Checked in emulated iPhone SE / iPhone 15 only; not yet on a real phone.
- `scripts/update-nas.sh` updates the NAS from GitHub keeping `.env`.

## Not done / known gaps
- Two-account live permission test (`scripts/live-permission-test.mjs`): Harry reports it was run on 2026-12-15; its results are not yet recorded in `docs/TEST_RESULTS.md`. Sharing links stay off until they are.
- Live check of v0.2.0 write operations on the DS223 (DSM's Upload API and background-task shapes are from the official guide; the upload sends `_sid` in the multipart body and falls back to the query string if DSM rejects that).
- Encrypted folders: copy/move in or out and zip downloads are refused for now. Not yet tried on the real NAS (try a small test folder first).
- Folder upload (drag a whole folder), trusted-device 2FA.
- Photos can't be pinch-zoomed in the viewer (page zoom is off by design, TD-027).

## Next step
v0.4.0 is merged and published. Encrypt a small test folder on the real NAS, open its files, run `scripts/decrypt-vault.mjs` against it once, and decrypt it back. Merge the v0.5.0 PR, publish, update, then try the panic button, a PDF, a text file, a folder of songs and the Storage page on the real NAS (DirSize and the Search size filter are from the official API guide, not yet seen on the DS223). Earlier step, if not done yet: merge the v0.2.1 privacy PR, publish the NAS build, update the NAS, work through `docs/HARDENING.md` (sets `.env` keys before the update), clear the site's old browser history once. Then:
Harry tries each write operation once on the NAS and runs the two-account live test (`scripts/live-permission-test.mjs`, now 31 checks incl. link replay).

## Resume notes for future sessions
- Repo layout: npm workspaces `backend/` (Fastify) and `frontend/` (Vite React).
- Run tests: `npm test`. Typecheck: `npm run typecheck`.
- Fake DSM for UI work: `npx tsx backend/test/runFakeDsm.ts` (test fixture only).
- Decisions log: `docs/TECHNICAL_DECISIONS.md`.
