# Architecture

```
Browser ──HTTPS──> Cloudflare Access ──> Cloudflare Tunnel (cloudflared)
                                              │  http
                                              ▼
                        ┌──────────── Docker container (Node 24, Fastify) ───────────┐
                        │  React SPA (static)                                         │
                        │  /api/auth   login, logout, session                          │
                        │  /api/files  shares, list, download (stream)                 │
                        │  /api/system diagnostics                                     │
                        │  SQLite (/data/app.db): app sessions (encrypted), audit log  │
                        └─────────────────────────────┬───────────────────────────────┘
                                                      │ DSM Web API (POST, user's own sid)
                                                      ▼
                                       DSM: SYNO.API.Auth, SYNO.FileStation.*
                                                      │
                                                      ▼
                                                 NAS storage
```

## Principles

1. **DSM is the only authority** for identity and file permissions. The app never decides whether a user may see or touch a file; it forwards the request with that user's own DSM session and reports DSM's answer.
2. **No NAS data in the container.** Only `/data` (SQLite) is mounted. There is no filesystem fallback.
3. **Secrets stay on the server.** Browser holds an opaque HttpOnly cookie. DSM `sid`/`SynoToken` are AES-256-GCM encrypted in SQLite; the cookie value is stored only as a SHA-256 hash.
4. **Stream, don't buffer.** Downloads pipe DSM's response body straight to the client.
5. **Small and boring.** One process, one container, no queues or workers. Fits a 2 GB ARM NAS.

## Backend layout (`backend/src`)

| Module | Role |
|---|---|
| `config.ts` | Zod-validated env. Missing NAS settings produce `configIssues` (shown on the setup screen) instead of a crash. |
| `synology/client.ts` | `DsmClient`: API discovery, version negotiation, login/logout, JSON calls, streaming calls, network error diagnosis. |
| `synology/filestation.ts` | `FileStation`: list shares, list folder, download. Normalises DSM responses. |
| `synology/errors.ts` | DSM error codes → `AppError`, per API family. |
| `sessions/` | `SessionCrypto` (HKDF keys, AES-GCM, CSRF HMAC) and `SessionStore` (idle + absolute expiry, sweep). |
| `security/` | Path validation, safe `Content-Disposition`, login throttle, Cloudflare Access JWT verifier. |
| `routes/` | `guard.ts` (session + CSRF + Access-binding preHandler), `auth.ts`, `files.ts`, `system.ts`. |
| `db/` | Drizzle schema, `node:sqlite` driver via Drizzle sqlite-proxy, SQL migrations runner. |
| `audit.ts` | Audit events (no credentials/tokens), pruned after 90 days. |

## Request lifecycle (file listing)

1. `onRequest`: if Cloudflare Access is configured, verify JWT → `req.edgeIdentity`.
2. `onRequest`: for mutating `/api` calls, check `Origin` and presence of `X-CSRF-Token`.
3. `preHandler` (`requireSession`): load session by cookie hash, enforce idle/absolute expiry, check Access identity binding, verify session-bound CSRF token on mutations.
4. Zod validates query; `validateDsmPath` rejects traversal/control chars.
5. `FileStation.list` → `DsmClient.call` → POST to DSM with the user's `_sid`.
6. DSM error → `AppError`. Session-type errors destroy the app session; permission errors are audited.

## Frontend layout (`frontend/src`)

React 19 + Vite + Tailwind v4 + TanStack Query + React Router. `api/client.ts` is the only place that talks to the backend. Routes: `/login`, `/setup`, `/browse/<share>/<path…>` (path segments URI-encoded so any name round-trips). Theme tokens are CSS variables (light/dark).

## Data model (SQLite)

- `sessions(id_hash PK, username, dsm_session_enc, edge_identity, created_at, last_seen_at, expires_at, user_agent, ip)`
- `audit_events(id, at, event, outcome, username, ip, detail)`
- `schema_migrations(name, applied_at)`

Future tables (favourites, recents, share-link metadata) will key on DSM username + path and will never grant access by themselves: every use re-checks through DSM.
