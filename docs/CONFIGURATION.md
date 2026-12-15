# Configuration reference

All settings are environment variables (see `.env.example`). Missing required values don't crash the app: the setup screen lists them and sign-in stays disabled.

| Variable | Default | Notes |
|---|---|---|
| `DSM_URL` | (required) | DSM base URL as seen from the container. No credentials allowed in the URL. |
| `DSM_CA_FILE` | | PEM CA bundle to verify DSM's certificate. |
| `DSM_TLS_REJECT_UNAUTHORIZED` | `true` | `false` only for a self-signed cert on a trusted link. |
| `DSM_REQUEST_TIMEOUT_MS` | `30000` | Header timeout for DSM calls. Downloads allow 5 min of inactivity. |
| `SESSION_SECRET` | (required) | ≥ 32 chars. Rotating it signs everyone out. |
| `SESSION_IDLE_MINUTES` | `15` | Inactivity timeout. |
| `SESSION_ABSOLUTE_HOURS` | `8` | Hard cap on a session. The cookie itself ends when the browser closes. |
| `COOKIE_SECURE` | `true` | Uses `__Host-` cookie + HSTS. `false` only for local http dev. |
| `PUBLIC_ORIGIN` | | e.g. `https://files.example.com`; used for Origin checks. |
| `TRUST_PROXY` | `loopback,uniquelocal` | Fastify trustProxy: `true`, hop count, or IP/CIDR list. |
| `CF_ACCESS_TEAM_DOMAIN` | | e.g. `team.cloudflareaccess.com`. Set with `CF_ACCESS_AUD`. |
| `CF_ACCESS_AUD` | | Access application AUD tag. When both are set, every request except `/healthz` needs a valid Access token, including the sign-in page. |
| `CF_ACCESS_ALLOWED_EMAILS` | | Comma-separated Access identities allowed to use the app, checked by the app on every request (a second lock behind the Access policy). |
| `ALLOW_WITHOUT_CF_ACCESS` | `false` | In production, sign-in is refused unless Cloudflare Access is configured. Set `true` only for a private, LAN-only deployment. |
| `MEDIA_BROWSER_CACHE` | `false` | `true` lets browsers cache thumbnails (1 h) and media (5 min) privately: faster, but copies stay on the device's disk until sign-out. |
| `AUDIT_RETENTION_DAYS` | `30` | How long sign-ins (with IP) and file operations (with paths) are kept. |
| `LOGIN_RATE_LIMIT_PER_MINUTE` | `10` | Per client IP. |
| `ACCOUNT_LOCKOUT_THRESHOLD` | `8` | Failures before lockout. |
| `ACCOUNT_LOCKOUT_MINUTES` | `15` | Lockout length. |
| `UPLOAD_MAX_BYTES` | `21474836480` (20 GiB) | Largest single upload. |
| `UPLOAD_STAGING_DIR` | `$DATA_DIR/uploads` | Where upload chunks are staged before going to DSM. Needs free space at least the size of the file plus 512 MB. |
| `UPLOAD_PUSH_TIMEOUT_MINUTES` | `120` | Max time to push one staged file to DSM. |
| `DATA_DIR` | `/data` in Docker | SQLite location. |
| `LOG_LEVEL` | `info` | pino level. |
| `HOST`, `PORT` | `0.0.0.0`, `8080` | Listen address inside the container. |
