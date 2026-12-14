# Phase 0: technical findings

Status: desk research complete (14 Dec 2026). Nothing here has yet been confirmed on the real DS223; items marked **[live]** need checking on the NAS (see `TEST_RESULTS.md`).

## Sources

- Synology, *DSM Login Web API Guide* (last updated 19 Apr 2023): https://global.download.synology.com/download/Document/Software/DeveloperGuide/Os/DSM/All/enu/DSM_Login_Web_API_Guide_enu.pdf
- Synology, *File Station Official API* guide: https://global.download.synology.com/download/Document/Software/DeveloperGuide/Package/FileStation/All/enu/Synology_File_Station_API_Guide.pdf
- Cloudflare Access JWT validation docs (Access application token, `Cf-Access-Jwt-Assertion`).

## 1. API discovery (`SYNO.API.Info`)

- `GET|POST /webapi/query.cgi?api=SYNO.API.Info&version=1&method=query&query=<comma-separated API names|all>`
- Returns, per API: `path` (relative to `/webapi/`), `minVersion`, `maxVersion`.
- **Implemented:** the backend queries the APIs it needs at runtime, caches the map for 10 minutes (this is non-sensitive metadata, not an authorisation decision), and picks the highest version both DSM and our code support. Nothing is hard-coded except `query.cgi`.

## 2. Authentication (`SYNO.API.Auth`)

| Item | Finding |
|---|---|
| Versions | 3 to 7 exist. Synology recommends **v6**. We use `min(DSM max, 6)` and fall back to v3 parameters on older DSM. |
| Login | `method=login`, `account`, `passwd`, `session`, `format=sid` (returns sid in JSON instead of a cookie), `otp_code` (2FA), v6+: `enable_syno_token=yes`, `enable_device_token`, `device_name`, `device_id`. |
| Response | `sid`; v6+: `synotoken` (CSRF token), `did` (device id for trusted-device 2FA skip). |
| Using the session | Pass `_sid` as a GET/POST parameter (or the `id` cookie). `SynoToken` is passed as a parameter. **We send `_sid` and `SynoToken` in POST bodies only**, so they never appear in URLs or access logs. |
| Logout | `method=logout` with the same `session` name. |
| Auth errors | 400 bad credentials, 401 disabled, 402 permission denied, 403 2FA code required, 404 2FA code failed, 406 2FA enforced (must enrol), 407 IP blocked, 408/409/410 password expired / must change. |
| Common errors | 101-104 bad/unknown API, method or version; 105 no permission; **106 session timeout; 107 duplicate login; 119 invalid sid; 150 request IP differs from login IP**. We treat 106/107/119/150 as "DSM session gone" and end the app session. |

### OTP / 2-step verification
- Documented flow: login without `otp_code` returns **403**; retry with `otp_code`. Implemented as a two-step login screen.
- Trusted-device skip (`enable_device_token` + `device_id`) is documented but **not implemented yet** (it would mean storing a long-lived device token; deferred until we decide where that lives).
- **Limitation:** the documented API covers TOTP codes only. DSM's *Secure SignIn* "approve sign-in" push and passkey / hardware-key sign-in are not part of the documented Web API, so accounts that rely solely on them cannot sign in through this app. **[live]** confirm behaviour for an account using Secure SignIn.
- Error 406 means DSM enforces 2FA for an account that hasn't enrolled; the user must enrol in DSM first.

### CSRF on the DSM side
- `SynoToken` is DSM's CSRF token for cookie-authenticated browser calls. **Live result (DS223, 2026-12-14):** logging in with `enable_syno_token=yes` and then sending `_sid` + `SynoToken` in the POST body made every File Station call fail with **119**. The app now logs in without requesting a SynoToken (it uses `format=sid` server-to-server, so DSM's browser CSRF defence doesn't apply), and would send any token as the `X-SYNO-TOKEN` header. `scripts/dsm-probe.mjs` tests each variant against a real DSM.

## 3. File Station (`SYNO.FileStation.*`)

- Most methods are v2 (DSM 6+); `CopyMove`, `Sharing`, `CheckPermission` are v3. v2 parameters that are strings or arrays are **JSON-encoded** (e.g. `folder_path="\"/home\""`, `additional=["size","time"]`).
- `List.list_share` (offset, limit, sort_by, sort_direction, `onlywritable`, additional: real_path, owner, time, perm, mount_point_type, volume_status) returns only shares the calling user can see.
- `List.list` (`folder_path` must start with a shared folder; offset/limit for pagination; `pattern`, `filetype`, additional: size, owner, time, perm, type, real_path). We never request `real_path` (volume paths are not needed and leak layout).
- `Download.download`: `path` array; multiple paths are returned as a zip (useful for "download folder"); `mode=open|download`. In `open` mode errors come back as HTTP 404. **[live]** confirm POST is accepted for download (we use POST to keep the sid out of the URL) and whether HTTP `Range` is honoured (needed for video seeking in phase 4).
- `Upload.upload`: multipart POST to `entry.cgi`, every parameter its own part, **file part last**, `Content-Length` required, default 3600 s timeout, `overwrite` semantics differ between v2 and v3. Phase 3 will stream uploads through without buffering.
- `Info.get` returns `hostname`, `is_manager`, `support_sharing`.
- File Station error codes: 400 invalid parameter, 401 unknown, 402 busy, 403-406 invalid user/group, **407 operation not permitted**, **408 no such file or directory**, 411 read-only filesystem, 414 already exists, 415/416 quota/space, 418-420 illegal name, 421 busy, 599 no such task.
- Permission authority: every call runs with the user's own sid, so DSM applies shared-folder permissions, ACLs and the **File Station application privilege** (Control Panel > Application Privileges). A user denied File Station should get 105/402/407. **[live]**
- `Sharing` (v3) exists for share links; to be investigated in phase 4 once the permission model is verified.

## 4. DS223 and DSM

- DS223: Realtek RTD1619B, 4-core ARMv8 (arm64), 2 GB DDR4 (not expandable). Docker images must be **linux/arm64**.
- DSM 7.x runs on DS223; Synology released DSM 7.3 in 2025. **[live]** record the exact installed DSM version and Container Manager version.
- Design consequences: Node runtime on Alpine, no native add-ons (SQLite via built-in `node:sqlite`), memory limit 384 MB, no background workers beyond a 5-minute session sweep, streaming for every file transfer, pagination at 200 items per page.

## 5. Networking and Cloudflare

- The container reaches DSM on the same NAS via the Docker bridge gateway (pinned to `172.29.223.1`). Confirmed live: the NAS's own LAN IP times out from a container; the gateway works (SYNO.API.Auth maxVersion 7 at `entry.cgi`). **DSM ports are never exposed publicly.**
- **Every DSM login comes from the container's IP.** DSM auto-block (Control Panel > Security > Protection) counts failures per IP, so a brute-force attempt could block the container and lock *everyone* out. Mitigation implemented: per-IP rate limit and per-account lockout in the app that trip before DSM's default thresholds. Do **not** add the container IP to DSM's allow list (that disables protection).
- Cloudflare Tunnel: add a public hostname (e.g. `files.example.com`) to the existing tunnel pointing at `http://<nas>:8090` (cloudflared on host) or `http://synology-file-manager:8080` (cloudflared container on the same Docker network).
- Cloudflare Access: validate the `Cf-Access-Jwt-Assertion` JWT against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, checking issuer and the application **AUD** tag. Implemented; an Access identity is only an edge gate, never a substitute for DSM login. The Access identity is bound to the app session so a cookie can't be replayed under another Access user.
