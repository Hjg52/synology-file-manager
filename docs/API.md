# HTTP API

All responses are JSON unless noted. Errors: `{"error":{"code":"FORBIDDEN","message":"..."}}`.
Mutating requests (`POST`) must send `X-CSRF-Token` (the value from `/api/auth/session` once signed in; any non-empty value for `/api/auth/login`).

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/healthz` | none | Liveness. No DSM call. |
| GET | `/api/system/status` | none (Access if enabled) | Configuration issues, DSM reachability, discovered API versions. |
| GET | `/api/auth/session` | cookie | `{authenticated, username, csrfToken, expiresAt, idleTimeoutMs}` |
| POST | `/api/auth/login` | none | Body `{username, password, otp?}`. Errors: `INVALID_CREDENTIALS`, `OTP_REQUIRED`, `OTP_INVALID`, `OTP_ENFORCED`, `TOO_MANY_ATTEMPTS`, `IP_BLOCKED`, `PASSWORD_EXPIRED`, `NOT_CONFIGURED`, `DSM_UNREACHABLE`. |
| POST | `/api/auth/logout` | cookie + CSRF | Ends DSM and app sessions. |
| GET | `/api/files/info` | cookie | `{username, hostname, supportSharing}` |
| GET | `/api/files/shares` | cookie | Query: `offset, limit (≤1000), sortBy (name|mtime), sortDir`. → `{items, total, offset}` |
| GET | `/api/files/list` | cookie | Query: `path` (e.g. `/home/Photos`), `offset, limit, sortBy (name|size|mtime|type), sortDir`. |
| GET | `/api/files/download` | cookie | Query: `path`. Streams the file as an attachment. Forwards `Range`. |

| GET | `/api/files/stream` | cookie | Query: `path`. Inline media for the viewer (allow-listed image/video/audio types only; never SVG/HTML). Honours `Range` (passes DSM's 206 through, or slices the stream itself if DSM ignores Range). Sandboxed CSP. |
| GET | `/api/files/thumb` | cookie | Query: `path`, `size` (`small`/`medium`/`large`), optional `v` (mtime cache-buster). DSM-generated JPEG via `SYNO.FileStation.Thumb`. Max 4 concurrent DSM thumbnail jobs. |

`FileItem`: `{name, path, isDir, size?, modifiedAt? (unix s), createdAt?, ext?, access?: {read, write, delete}}`. `access` is DSM's ACL summary for display only; DSM re-checks every operation.

Session-type failures return 401 `SESSION_EXPIRED` or `UNAUTHENTICATED`; permission failures return 403 `FORBIDDEN`.
