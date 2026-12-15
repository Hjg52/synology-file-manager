# Security review: privacy first (2026-12-15, v0.2.1)

Scope: everything a person who is **not** signed in, or someone with the same browser, a copy of a link, the logs, or a network position, could learn about files, folder names, file properties or sign-ins.

## Verdict
Before sign-in, the app reveals nothing about files: every file route answers the same `401 Please sign in.` before it looks at the request, and no NAS call is made. Identity and permissions stay with DSM. The main privacy gaps were **outside** the authentication check: file and folder names were leaking into URLs, browser history, server logs and browser storage. All of those are fixed in v0.2.1.

## Findings and fixes

| # | Finding (before) | Severity | Fix in v0.2.1 |
|---|---|---|---|
| P1 | Folder path in the address bar (`/browse/home/Private/...`): kept in browser history, synced to other devices, offered by autocomplete, visible over the shoulder. | High | Address bar always shows `/browse`; folder lives in the tab's history state. Back/forward/reload still work. |
| P2 | File paths in GET URLs (`/download?path=`, `/stream`, `/thumb`, `/archive`, `/list`): visible in the browser's download list, dev tools, Cloudflare analytics/logs and our logs. | High | GET URLs carry an opaque ref (AES-GCM, bound to the session). Listings and favourite removal are POST bodies. Refs stop working at sign-out and can't be used by another account (tested). |
| P3 | Fastify logged every request URL (with paths) to the container log; audit lines printed paths; upload log printed destination folder. | High | Request log records the route pattern only. Paths stay in the admin-only audit table, not stdout. Tested with a log capture. |
| P4 | "Recently opened" file names kept in browser localStorage, surviving sign-out on a shared computer. | Medium | Stored per user on the server; old browser entries deleted on next load. |
| P5 | Thumbnails/media cached by the browser (1 h) under path URLs; another account in the same browser could get a cached thumbnail for a known URL. | Medium | URLs are per-session refs (no cross-account cache hits); sign-out and expiry send `Clear-Site-Data: "cache"`. |
| P6 | `/api/system/status` told anyone (who passed Cloudflare) the version, DSM API inventory and security settings. | Low | Anonymous callers only learn "configured" and "DSM reachable". Details need sign-in. |
| P7 | Session cookie persisted for 12 h even after the browser closed. | Low | Browser-session cookie; server still enforces 30 min idle / 12 h absolute. |
| P8 | `Referrer-Policy: same-origin`; no crawler opt-out. | Info | `no-referrer`; `X-Robots-Tag: noindex, nofollow, noarchive`. |
| P9 | After sign-out, the "return to" folder stayed in history state. | Low | Cleared on sign-out; no return-to path is stored. |

## Round 2: maximum hardening (same day, Cloudflare kept)
Harry chose to keep Cloudflare Tunnel + Access and harden it rather than move to a private network.

| # | Change | Why |
|---|---|---|
| H1 | With Access configured, **every** request except `/healthz` needs a valid Access token, including the sign-in page and static files. | Someone who reaches the container directly (LAN, a misrouted tunnel hostname) gets a bare 403 and learns nothing, not even that a sign-in page exists. |
| H2 | `CF_ACCESS_ALLOWED_EMAILS`: the app checks the Access identity against your own list on every request. | A second lock if the Access policy is ever loosened by mistake. |
| H3 | Production refuses sign-in unless Access validation is configured (`ALLOW_WITHOUT_CF_ACCESS=true` to override for LAN-only use). | Fail closed instead of silently running without the edge check. |
| H4 | Thumbnails and media are `no-store` by default (`MEDIA_BROWSER_CACHE=true` to re-enable caching). | No copies on the device's disk at all. |
| H5 | Defaults: idle timeout 15 min (was 30), absolute 8 h (was 12), audit retention 30 days (was 90). | Shorter windows for an unattended or stolen session; less history kept. |
| H6 | Sessions no longer store IP address or browser; only the audit log keeps the sign-in IP, for the retention period. | Less personal data at rest. |
| H7 | **Sign out everywhere** (`POST /api/auth/logout-all` + button). | End a session left open on another device. |
| H8 | `Permissions-Policy` disables camera, microphone, location, payment, USB, topics. | Defence in depth. |
| H9 | `docs/HARDENING.md`: Cloudflare, tunnel, DSM, router and account settings with SSH commands. | Most of the remaining risk is configuration outside the app. |

## Checked and fine
- Session ids: 256-bit random, only a SHA-256 is stored; `HttpOnly`, `Secure`, `SameSite=Strict`, `__Host-` prefix. DSM sid/SynoToken never reach the browser and are AES-GCM encrypted at rest.
- CSRF: custom header + Origin check + session-bound HMAC token.
- Cloudflare Access JWT verified on every `/api` request (issuer, audience, RS256) when configured; Access identity is bound to the session.
- Path validation before DSM; refs are re-validated after decryption.
- Downloads are always attachments with `nosniff`; inline media is allow-listed and sandboxed.
- `npm audit --omit=dev`: 0 vulnerabilities.

## Remaining risks (accepted or need Harry)
1. **Cloudflare Access must be on and narrow** (now enforced by the app in production; see `HARDENING.md` §2). It is the only thing between the internet and the sign-in page. Confirm `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` are set, and that the Access policy allows only your own email addresses.
2. **Port binding.** Keep `HOST_BIND=127.0.0.1` (the default) unless cloudflared runs on another machine, and never forward port 8090 on the router.
3. **Cloudflare terminates TLS**, so Cloudflare itself can technically see traffic. Inherent to Tunnel; refs keep names out of what Cloudflare logs.
4. **Old browser history.** Folder URLs visited before v0.2.1 are still in your browser history. Clear history for the site once.
5. **Admin-side records.** The audit table (90 days) holds file operations with paths, and the sessions table holds sign-in IP and browser. Only someone with root on the NAS can read them.
6. **The browser's download list** shows a downloaded file's name (unavoidable); its link is an expired ref.
7. **Live permission test** (`scripts/live-permission-test.mjs`) with two DSM accounts is still to run. Until then, DSM permission enforcement through the app is only proven against the test fake.
