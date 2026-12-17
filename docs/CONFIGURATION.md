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
| `PUBLIC_ORIGIN` | | e.g. `https://files.example.com`; used for Origin checks. Also required for passkeys: passkeys are bound to this exact host name, so changing it makes existing passkeys stop working. |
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
| `UPLOAD_VERIFY` | `md5` | How each upload is checked once it's on the NAS. `md5`: DSM computes the stored file's MD5 and it must equal the MD5 of what the browser sent (falls back to `size` if DSM can't). `size`: compare sizes only (faster on very large files). `off`: no check. Chunk SHA-256 checks on the way in always apply. |
| `DATA_DIR` | `/data` in Docker | SQLite location, and the folder-lock key. |
| `FOLDER_LOCK_KEY_FILE` | `$DATA_DIR/folder-locks.key` | Key that encrypts folder-lock records (created on first start, mode 600). Keep it with the database: without it, locked folders can't be listed (see below). |
| `LOG_LEVEL` | `info` | pino level. |
| `HOST`, `PORT` | `0.0.0.0`, `8080` | Listen address inside the container. |

## Folder locks

Locked folders (v0.3.0) are stored in the `folder_locks` table: the folder path and the name shown while locked are encrypted with the key in `FOLDER_LOCK_KEY_FILE`, the password only as a scrypt hash. The key lives in the same Docker volume as the database, so normal updates keep it. Changing `SESSION_SECRET` does not affect locks.

If the key file is lost or replaced, the app **fails closed**: that account's folder listings show an error instead of revealing locked folders. To recover, restore the key file, or remove that account's locks (the folders then show normally and can be locked again):

```sh
sudo docker exec synology-file-manager node -e "new (require('node:sqlite').DatabaseSync)('/data/app.db').prepare('DELETE FROM folder_locks WHERE username = ?').run(process.argv[1])" "<dsm username in lower case>"
```

The same command resets a lock whose password has been forgotten (it removes all of that account's locks). There is no other recovery: the password is not stored.

## Encrypted folders

An unlocked folder's menu has **Encryption…** (v0.4.0). Step 1 makes encrypted copies; step 2 checks every copy and only then deletes the originals. The key and the encrypted index live in the folder on the NAS (`.sfm-vault`, `.sfm-index-a/-b`), not in `/data`, so the app's database and key file are not needed to recover it.

**There is no password reset.** The lock reset command above does not help an encrypted folder (decrypt it first if you want to remove its lock). Keep the password somewhere safe.

After step 2, empty DSM's Recycle Bin for that shared folder (Control Panel > Shared Folder > Action > Empty all Recycle Bins), and remember older snapshots or backups still hold the unencrypted files.

To decrypt without the app (password asked for, nothing in the encrypted folder is changed, the output folder must not exist yet):

```sh
sudo docker run --rm -it -v /volume1:/volume1 node:24-alpine \
  node /volume1/docker/synology-file-manager/scripts/decrypt-vault.mjs \
  "/volume1/<share>/<encrypted folder>" "/volume1/<share>/<encrypted folder> (decrypted)"
```
