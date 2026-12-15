# HTTP API

All responses are JSON unless noted. Errors: `{"error":{"code":"FORBIDDEN","message":"..."}}`.
Mutating requests (`POST`, `PUT`, `DELETE`) must send `X-CSRF-Token` (the value from `/api/auth/session` once signed in; any non-empty value for `/api/auth/login`).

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

| GET | `/api/files/archive` | cookie | Query: `path` (repeat for several, ≤200). Folders or several items as one zip built by DSM. Always an attachment. |
| POST | `/api/files/folder` | cookie + CSRF | `{parent, name}` → `{item}`. |
| POST | `/api/files/rename` | cookie + CSRF | `{path, name}` → `{item}`. Shared folders can't be renamed here. |
| POST | `/api/files/transfer` | cookie + CSRF | `{paths[≤500], dest, mode: "copy"\|"move", overwrite?}` → `{taskId}`. Without `overwrite`, an existing name fails the task with 409 `CONFLICT`. |
| POST | `/api/files/delete` | cookie + CSRF | `{paths[≤500]}` → `{taskId}`. Recursive. Shared folders refused. |
| GET | `/api/files/tasks/:id` | cookie | `{kind, finished, progress (0..1), current?}`. DSM errors surface here (403/404/409...). Task ids are opaque and only valid for the session that started them. |
| POST | `/api/files/tasks/:id/cancel` | cookie + CSRF | Stops the DSM task. |
| POST | `/api/files/search` | cookie + CSRF | `{path, query}` → `{searchId}`. Recursive DSM search (`SYNO.FileStation.Search`) as the user. |
| GET | `/api/files/search/:id` | cookie | Query `offset, limit (≤500)` → `{finished, items, total, offset}`. Poll until `finished`. |
| DELETE | `/api/files/search/:id` | cookie + CSRF | Stops and cleans the DSM search. |
| POST | `/api/files/uploads` | cookie + CSRF | `{dest, name, size, mtime?, overwrite?}` → upload status + `chunkSize`. Checks the size limit and staging space. |
| PUT | `/api/files/uploads/:id?offset=N` | cookie + CSRF | Raw `application/octet-stream` chunk (≤64 MB, `Content-Length` required). Must start at the server's `received` offset; a failed chunk is rolled back and can be resent. |
| POST | `/api/files/uploads/:id/complete` | cookie + CSRF | All bytes received: pushes the file to DSM in the background with the user's session. |
| GET | `/api/files/uploads/:id` | cookie | `{id, name, dest, size, received, state: receiving\|pushing\|done\|error, error?}` |
| DELETE | `/api/files/uploads/:id` | cookie + CSRF | Abort and delete the staged data. |
| GET | `/api/files/favourites` | cookie | `{items: [{path, name, isDir}]}` for the signed-in user. |
| POST | `/api/files/favourites` | cookie + CSRF | `{path, isDir}`. Max 200. A bookmark only; it never grants access. |
| DELETE | `/api/files/favourites?path=` | cookie + CSRF | Remove one. |

`FileItem`: `{name, path, isDir, size?, modifiedAt? (unix s), createdAt?, ext?, access?: {read, write, delete}}`. `access` is DSM's ACL summary for display only; DSM re-checks every operation.

Session-type failures return 401 `SESSION_EXPIRED` or `UNAUTHENTICATED`; permission failures return 403 `FORBIDDEN`.
