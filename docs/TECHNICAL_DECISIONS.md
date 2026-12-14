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
