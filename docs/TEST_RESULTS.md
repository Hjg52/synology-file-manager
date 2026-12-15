# Test results

## Automated (CI and local), 2026-12-15 (v0.2.0)

| Suite | Result |
|---|---|
| Backend (Vitest, 92 tests) | **All pass** |
| Frontend (Vitest + Testing Library, 7 tests) | **All pass** |
| Browser walkthrough (Playwright, app + fake DSM) | New folder, upload, upload conflict → Replace, multi-select, copy to another share, rename, delete with confirmation, favourite, recursive search, permission-denied delete on a read-only share, dark mobile layout. No page errors other than the expected 403. |
| TypeScript (backend + frontend) | **Clean** |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| Docker image build (linux/amd64, local) | **Builds**; container healthy with read-only root FS and `cap_drop: ALL`; logs checked for password, sid and cookie values (none found) |
| `scripts/live-permission-test.mjs` dry run against the test fake | 31/31 checks pass on v0.2.1 (dry run only, proves the script works) |

What the automated tests cover (against a **fake DSM** that implements the documented request/response shapes, in `backend/test/fakeDsm.ts`):

- Login success, wrong password, unknown user, OTP required → OTP accepted, OTP rejected, input validation.
- Credentials sent in POST body; Auth version negotiated from `SYNO.API.Info` (capped at v6; v3 fallback).
- Cookie flags (`HttpOnly`, `Secure`, `SameSite=Strict`, `__Host-`); DSM sid never in responses, headers or cookie.
- DB stores neither the cookie value nor the sid in plaintext; secret rotation invalidates sessions.
- Idle and absolute expiry; background sweep; DSM-side expiry (106) ends the app session; re-login replaces the old session and logs it out of DSM.
- Logout ends the DSM session; old cookie unusable; CSRF token required.
- CSRF: missing header, wrong token, cross-origin `Origin`.
- Per-account lockout (and that locked attempts never reach DSM) and per-IP rate limit.
- Each request uses the caller's own sid; two users see different shares; DSM denial (407) surfaces as 403; path traversal rejected before DSM; downloads stream with forced attachment and filtered headers; 404 for missing files.
- Cloudflare Access: missing/invalid/wrong-audience JWT rejected; valid Access JWT alone does not grant file access; session revoked when Access identity changes; `/healthz` open.
- Unconfigured app starts and explains what's missing; missing File Station APIs reported.
- v0.2.0 write operations: create folder, rename (incl. clash → 409), copy/move with overwrite off/on, move-into-itself refused before DSM, recursive delete, shared-folder roots protected, DSM denial (read-only share, other user's share) → 403 including nested task errors; task and search ids unusable by another session; zip download naming and permission; favourites per user and never granting access; chunked upload (UTF-8 names, multi-MB chunks above the JSON body limit, out-of-order/oversized/foreign chunks rejected, abort cleans staging, size limit, conflict and overwrite, `_sid` query-string fallback); CSRF required on every write.

**These do not prove that real DSM enforces permissions.** That is what the live tests below are for.

## Live tests on the DS223: in progress

Run after deploying (see DEPLOYMENT.md). Prepare two DSM accounts:
- **Account A** with read access to some folder, e.g. `/Family/Finance`.
- **Account B** with **no** access to that folder (and ideally read-only access to another share).

```bash
node scripts/live-permission-test.mjs --url http://<nas-ip>:8090 \
  --restricted-path /Family/Finance --file /Family/Finance/<some file>
```

| # | Check | Result |
|---|---|---|
| L1 | App reaches DSM; required APIs discovered (record versions) | **Pass** 2026-12-14 via Docker gateway. DSM offers Auth max v7 (app uses v6, `entry.cgi`); Info v2, List v2, Download v2, Upload v3, CreateFolder v2, Rename v2, CopyMove v3, Delete v2, Search v2, Sharing v3, Thumb v3 |
| L2 | Wrong password rejected | pending |
| L3 | Account A signs in; shares listed | pending |
| L4 | Account A opens restricted folder and downloads file | pending |
| L5 | Account B denied restricted folder (expect 403) | pending |
| L6 | Account B denied A's file download | pending |
| L7 | Path traversal rejected | pending |
| L8 | Logout invalidates session | pending |
| L9 | 2-step verification sign-in with a TOTP-enabled account | pending (manual) |
| L10 | Idle expiry: wait > `SESSION_IDLE_MINUTES`, refresh → back to sign-in | pending (manual) |
| L11 | DSM-side expiry: DSM Control Panel > Info Center > Connected users > kick the session → next click returns to sign-in | pending (manual) |
| L12 | User without File Station application privilege is refused | pending (manual) |
| L13 | Download via POST works on installed DSM; Range support (INFO line) | pending |
| L14 | Container memory at idle and while downloading a multi-GB file (Container Manager > Container > Details) | pending |
| L15 | Through Cloudflare: Access login, then DSM login; LAN request without Access JWT is rejected when Access validation is on | pending (manual) |

### Deployment issues found and fixed on first deploy (2026-12-14)
1. `cpus:` limit refused by DSM kernel ("NanoCPUs can not be set") → removed.
2. Root-owned bind-mounted `./data` → SQLite "unable to open database file" restart loop → named volume.
3. Container could not reach the NAS's LAN IP (connect timeout, even with firewall rule) → DSM via bridge gateway, subnet pinned.
4. SSH rebuild without `-p <project>` left the old container running → documented.
