# Security model

## Threats considered

| Threat | Control |
|---|---|
| Stolen DSM password via the app | Password is forwarded once to DSM over POST and never stored or logged (pino redaction + tests asserting it never reaches DB/logs). |
| Session hijack via XSS | Cookie is `HttpOnly`; strict CSP (`script-src 'self'`, no inline scripts); React escapes output; downloads are always `attachment` + `nosniff`. |
| DSM sid exposure | sid/SynoToken never sent to the browser; encrypted at rest; sent to DSM only in POST bodies. |
| CSRF | SameSite=Strict, mandatory custom header, Origin check, session-bound HMAC token. No CORS. |
| Brute force | Per-IP rate limit on login, per-account lockout, both tripping before DSM auto-block. |
| Privilege escalation / IDOR | No app-side permission logic: every file call uses the caller's own sid; DSM decides. The app never holds an admin session. |
| Path traversal | Paths must be absolute, start with a share, contain no `.`/`..`/empty segments, backslashes or control characters; normalised to NFC; rejected before DSM. |
| Bypassing Cloudflare Access (e.g. LAN or tunnel misconfig) | Optional backend JWT verification with issuer + audience; Access identity bound to the session. |
| Header injection via file names | `Content-Disposition` built from a sanitised ASCII fallback + RFC 5987 encoding (tested with CR/LF/quotes). |
| Container compromise blast radius | Runs as `node` (uid 1000), read-only root FS, `cap_drop: ALL`, `no-new-privileges`, memory limit, no NAS volumes mounted. |
| Expired/revoked DSM sessions | DSM 106/107/119/150 end the app session immediately. |
| Secret rotation | Changing `SESSION_SECRET` invalidates all sessions safely (decrypt fails → treated as expired). |

## Audit log

`audit_events` records: login success/failure (with reason code), logout, session expiry, access denied (method + route + DSM code), CSRF rejection, rate limiting, Access identity mismatch. It never stores passwords, OTPs, sids, tokens or cookie values. Retained 90 days.

## Known limitations (prototype)

- DSM Secure SignIn approve-sign-in / passkeys are not available through the documented API; TOTP is.
- Trusted-device 2FA skip is not implemented (users enter a code each login when 2FA is on).
- `/api/system/status` is unauthenticated (by design for the setup screen); it reveals no hostnames or secrets. Keep the app behind Cloudflare Access.
- Account lockout is in memory and resets on container restart; the per-IP limiter is also in memory. Acceptable for a single-instance home deployment.
- Lockout keyed by username can be used to lock a known user out for 15 minutes (accepted trade-off; Cloudflare Access in front limits who can try).

## Operational guidance

- Always set `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` in production.
- Keep `COOKIE_SECURE=true` (default) behind Cloudflare.
- Bind the container port to `127.0.0.1` (default) unless cloudflared runs elsewhere on your LAN.
- Prefer verifying DSM's certificate (`DSM_CA_FILE`); `http://172.29.223.1:5000` (the pinned Docker gateway, i.e. the NAS) is acceptable because traffic never leaves the NAS.
- Never allow-list the container IP in DSM auto-block.
- Run `npm audit --omit=dev` before each release (CI does this).

## Reporting

This is a private project. Record findings in GitHub issues on the private repository.
