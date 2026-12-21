# HTTP API

All responses are JSON unless noted. Errors: `{"error":{"code":"FORBIDDEN","message":"..."}}`.
**Refs.** Every item the server returns (shares, listings, search results, favourites, recents, created/renamed items) carries `ref`: an opaque AES-GCM token for its path, bound to the current session. GET URLs take `r=<ref>` instead of a path, so file names never appear in URLs. A ref from another session, an old session or a tampered one gets `400 INVALID_REQUEST` without any DSM call.

Mutating requests (`POST`, `PUT`, `DELETE`) must send `X-CSRF-Token` (the value from `/api/auth/session` once signed in; any non-empty value for `/api/auth/login`).

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/healthz` | none | Liveness. No DSM call. |
| GET | `/api/system/status` | none (Access if enabled) | Anonymous and configured: only `{limited: true, configured, issues: [], dsm: {reachable}}`. Full diagnostics (version, API versions, cookie/Access settings) only while setup is unfinished or to a signed-in user. |
| GET | `/api/auth/session` | cookie | `{authenticated, username, csrfToken, expiresAt, idleTimeoutMs}` |
| POST | `/api/auth/login` | none | Body `{username, password, otp?}`. Errors: `INVALID_CREDENTIALS`, `OTP_REQUIRED`, `OTP_INVALID`, `OTP_ENFORCED`, `TOO_MANY_ATTEMPTS`, `IP_BLOCKED`, `PASSWORD_EXPIRED`, `NOT_CONFIGURED`, `DSM_UNREACHABLE`. |
| POST | `/api/auth/logout` | cookie + CSRF | Ends DSM and app sessions. |
| GET | `/api/files/info` | cookie | `{username, hostname, supportSharing}` |
| GET | `/api/files/shares` | cookie | Query: `offset, limit (≤1000), sortBy (name|mtime), sortDir`. → `{items, total, offset}` |
| POST | `/api/files/list` | cookie + CSRF | Body: `{path, offset?, limit?, sortBy? (name|size|mtime|type), sortDir?}`. POST so folder names stay out of URLs. |
| GET | `/api/files/download` | cookie | Query: `r` (item ref). Streams the file as an attachment with `Content-Length`, `Accept-Ranges`, `ETag` and `Last-Modified` (from DSM's size + mtime). `Range` (one range) → 206; `If-Range` that doesn't match → whole file (200), so a resumed download never mixes versions. Encrypted-folder files also carry `Repr-Digest: sha-256=:…:`. |
| GET | `/api/files/stream` | cookie | Query: `r`. Bytes for the viewer. Allow-listed image/video/audio types are sent inline (never SVG/HTML); PDF, text, `docx/docm/xlsx/xlsm/pptx/pptm`, `epub`, `zip/cbz` and `heic/heif` as `application/octet-stream` attachments that only the app's own readers use. Other types: 400. Honours `Range` (passes DSM's 206 through, or slices the stream itself if DSM ignores Range). Sandboxed CSP. |
| GET | `/api/files/thumb` | cookie | Query: `r`, `size` (`small`/`medium`/`large`), optional `v` (mtime cache-buster). DSM-generated JPEG via `SYNO.FileStation.Thumb`. Max 4 concurrent DSM thumbnail jobs. |

| GET | `/api/files/archive` | cookie | Query: `r` (repeat for several, ≤200). Folders or several items as one zip built by DSM. Always an attachment. |
| POST | `/api/files/folder` | cookie + CSRF | `{parent, name}` → `{item}`. |
| POST | `/api/files/rename` | cookie + CSRF | `{path, name}` → `{item}`. Shared folders can't be renamed here. |
| POST | `/api/files/rename-batch` | cookie + CSRF | `{items: [{path, name}] (≤500), dryRun}` → `{results: [{path, status, message?}]}`, status `ok` (dry run), `renamed`, `same`, `taken`, `invalid`, `folder`, `missing` or `failed`. Never overwrites. |
| POST | `/api/files/trash/restore` | cookie + CSRF | `{paths[≤50]}` in a Recycle Bin → `{results: [{path, status: "restored"\|"renamed"\|"failed", to?, message?}]}`. |
| GET, POST | `/api/files/trash/settings` | cookie (+ CSRF) | Auto-empty timer: `{days: 7-365 \| null}`. |
| POST | `/api/files/trash/expired` | cookie + CSRF | `{days}` → `{files, bytes, more}`: what the timer would remove now. Changes nothing. |
| POST | `/api/files/trash/auto` | cookie + CSRF | Runs the caller's timer if it is on and 24 h have passed → `{started}`. |
| POST | `/api/files/transfer` | cookie + CSRF | `{paths[≤500], dest, mode: "copy"\|"move", overwrite?}` → `{taskId}`. Without `overwrite`, an existing name fails the task with 409 `CONFLICT`. |
| POST | `/api/files/delete` | cookie + CSRF | `{paths[≤500]}` → `{taskId}`. Recursive. Shared folders refused. |
| GET | `/api/files/tasks/:id` | cookie | `{kind, finished, progress (0..1), current?}`. DSM errors surface here (403/404/409...). Task ids are opaque and only valid for the session that started them. |
| POST | `/api/files/tasks/:id/cancel` | cookie + CSRF | Stops the DSM task. |
| POST | `/api/files/search` | cookie + CSRF | `{path, query}` → `{searchId}`. Recursive DSM search (`SYNO.FileStation.Search`) as the user. |
| GET | `/api/files/search/:id` | cookie | Query `offset, limit (≤500)` → `{finished, items, total, offset}`. Poll until `finished`. |
| DELETE | `/api/files/search/:id` | cookie + CSRF | Stops and cleans the DSM search. |
| POST | `/api/files/uploads/check` | cookie + CSRF | `{dest, names[1..200]}` → `{existing: ("file"\|"folder"\|null)[]}`, in the order given. Asked before uploading so Replace comes first. Follows folder locks like a listing; names the user can't see come back as `null`. |
| POST | `/api/files/uploads` | cookie + CSRF | `{dest, name, size, mtime?, overwrite?, expectSha256?, resume?}` → upload status (incl. `chunkSize`, `doneChunks`). Without `overwrite`, a name already taken is refused before any data is sent: 409 `EXISTS` for a file, 409 `EXISTS_FOLDER` for a folder. Checks the size limit and staging space. If the same account has an unfinished upload of the same file (folder, name, size, mtime) it is returned instead, so the client resumes it, unless `resume: false`. `expectSha256` (text editor): replace the file only if the NAS copy still has this SHA-256; otherwise the upload ends in state `error` with code `CHANGED` and nothing is written. |
| PUT | `/api/files/uploads/:id?offset=N` | cookie + CSRF | One chunk, `application/octet-stream`. `offset` is a multiple of `chunkSize` (8 MiB); length is exactly `chunkSize` (last chunk: the rest). Chunks may arrive in any order, up to 4 at once (503 `BUSY` beyond that). Headers: `X-Chunk-SHA256` (base64 SHA-256 of the decoded bytes; mismatch → 400, resend), `Content-Encoding: gzip` optional with `X-Chunk-Length` (decoded length). A chunk sent again replaces itself. |
| POST | `/api/files/uploads/:id/complete` | cookie + CSRF | All chunks received (423 `LOCKED` if the folder was locked meanwhile; the staged data is kept): pushes the file to DSM in the background with the user's session (retried if the connection drops), re-checking every chunk's hash, then verifies the stored copy (`UPLOAD_VERIFY`). |
| GET | `/api/files/uploads/:id` | cookie | `{id, name, dest, size, received, pushed, chunkSize, doneChunks?, state: receiving\|pushing\|verifying\|done\|error, verified?: md5\|size\|none, error?}` |
| DELETE | `/api/files/uploads/:id` | cookie + CSRF | Abort and delete the staged data. |
| GET | `/api/files/favourites` | cookie | `{items: [{path, name, isDir, ref}]}` for the signed-in user. |
| POST | `/api/files/favourites` | cookie + CSRF | `{path, isDir}`. Max 200. A bookmark only; it never grants access. |
| POST | `/api/files/favourites/remove` | cookie + CSRF | Body `{path}`. Remove one. |
| POST | `/api/files/locks` | cookie + CSRF | `{path, password, disguise?}`. Lock a folder (DSM must let the user list it). Shows as locked straight away. |
| POST | `/api/files/locks/:id/unlock` | cookie + CSRF | `{password}` → `{path, ref}`. Unlocked for this session until `lock-all`/`lock`. 5 wrong passwords → 15 min wait. |
| POST | `/api/files/locks/:id/lock` | cookie + CSRF | Lock one again. |
| POST | `/api/files/locks/lock-all` | cookie + CSRF | Lock everything for this session. The browser calls this on every page load. |
| POST | `/api/files/locks/:id/update` | cookie + CSRF | `{password, disguise, newPassword?}`. |
| POST | `/api/files/locks/:id/remove` | cookie + CSRF | `{password}`. Refused (409) for an encrypted folder: decrypt it first. |
| GET | `/api/files/locks/:id/status` | cookie | `{encrypted, state, job}`; state `encrypting`/`copies`/`encrypted`/`decrypting`/null; job `{kind, running, done, total, bytesDone, bytesTotal, error?}`. |
| POST | `/api/files/locks/:id/encrypt` | cookie + CSRF | `{password}`. Step 1 (or resume): encrypted copies, originals untouched. Runs in the background. |
| POST | `/api/files/locks/:id/finish` | cookie + CSRF | `{password}`. Step 2: verify every copy, then delete originals. |
| POST | `/api/files/locks/:id/discard` | cookie + CSRF | `{password}`. Cancel before step 2: delete the copies. |
| POST | `/api/files/locks/:id/decrypt` | cookie + CSRF | `{password}`. Write the files back unencrypted, then delete the encrypted ones. |
| GET | `/api/files/storage/volumes` | cookie | `{volumes: [{shares, free, total, readonly}]}`, shares grouped by volume. |
| POST | `/api/files/storage/measure` | cookie + CSRF | `{path}` → `{id}`. Starts DSM DirSize for one folder. |
| GET | `/api/files/storage/measure/:id` | cookie | `{finished, size, files, dirs}`. |
| POST | `/api/files/storage/measure/:id/cancel` | cookie + CSRF | Stops it. |
| POST | `/api/files/storage/big` | cookie + CSRF | `{path, minMb}` → `{id}` (null inside an encrypted folder). |
| GET | `/api/files/storage/big/:id` | cookie | `{finished, items}`: up to 50 biggest files, locked areas left out. |
| POST | `/api/files/duplicates` | cookie + CSRF | `{path}` → `{id}`. Starts a read-only duplicate check, replacing this session's last one. |
| GET | `/api/files/duplicates/:id` | cookie | `{state, files, comparedBytes, compareBytes, found, groups, copies, wasted, skipped, partial, error?}`; state `listing`/`comparing`/`done`/`error`. |
| GET | `/api/files/duplicates/:id/groups?offset&limit` | cookie | `{groups: [{id, files}], next}`, in the order found (biggest files first). Pass `next` as the next `offset`. |
| POST | `/api/files/duplicates/:id/check` | cookie + CSRF | `{paths}` (max 500). 409 unless every file is unchanged and an unchanged copy of each stays. Deletes nothing. |
| POST | `/api/files/duplicates/:id/stop` | cookie + CSRF | Stops it and forgets the results. |

Locked folders appear in listings as `{name: <disguise or real name>, path: "locked:<id>", ref: "", isDir: true, lock: {id, state: "locked"}}`; anything inside them is left out of listings, search, favourites and recents, and every route that takes a path or ref inside one answers `423 LOCKED`. Unlocked ones carry `lock: {id, state: "unlocked", disguise}`, and listings inside them carry `inLock: true`. Inside an encrypted folder listings also carry `encrypted: true`; the internal `.sfm-*` and `<id>.sfm` files are never listed. Copy/move into or out of an encrypted folder answers 409 and zip downloads 400.
| GET | `/api/files/recents` | cookie | `{items: [{path, name, isDir: false, modifiedAt?, ref}]}`, newest first, max 12, per user. |
| POST | `/api/files/recents` | cookie + CSRF | Body `{path, modifiedAt?}`. Records an opened file. |
| POST | `/api/files/recents/clear` | cookie + CSRF | Forget all of the user's recents. |

`FileItem`: `{name, path, isDir, size?, modifiedAt? (unix s), createdAt?, ext?, access?: {read, write, delete}}`. `access` is DSM's ACL summary for display only; DSM re-checks every operation.

Session-type failures return 401 `SESSION_EXPIRED` or `UNAUTHENTICATED`; permission failures return 403 `FORBIDDEN`.
| POST | `/api/auth/panic` | cookie + CSRF | Panic button: lock all folders in every session, stop encryption jobs, end every session of the account (DSM too), withdraw passkey sign-in from every browser. Answers `Clear-Site-Data: "cache", "cookies", "storage"`. |
| POST | `/api/auth/passkey/options` | none (rate-limited) | Passkey sign-in challenge (discoverable, no account names) + PRF salt. |
| POST | `/api/auth/passkey/login` | none (rate-limited) | `{response, prf}`: needs this browser's `sfm_device` marker from a password sign-in (403 otherwise); verifies the passkey, opens its secret, signs in to DSM (password + trusted-device token), starts a session. |
| GET | `/api/auth/passkeys` | cookie | This account's passkeys (name, added, last used). |
| POST | `/api/auth/passkeys/start` | cookie + CSRF | `{password, otp?, name}`: DSM checks them and issues a trusted-device token; returns creation options. |
| POST | `/api/auth/passkeys/finish` | cookie + CSRF | `{response, prf?}`: saves the passkey, or returns options for one more prompt to get PRF. |
| POST | `/api/auth/passkeys/prf` | cookie + CSRF | `{response, prf}`: the PRF step; refuses passkeys without PRF. |
| POST | `/api/auth/passkeys/:id/remove` | cookie + CSRF | Removes one of the caller's passkeys. |
| GET | `/api/auth/sessions` | cookie | This account's signed-in devices: `{ref, device, createdAt, lastSeenAt, current}` (`ref` = SHA-256 of the session id). |
| POST | `/api/auth/sessions/:ref/end` | cookie + CSRF | Signs out one other device of this account (not the current one). |
