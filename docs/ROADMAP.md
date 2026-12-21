# Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 Research | DSM Auth/File Station/Cloudflare findings | **Done** (`PHASE0_FINDINGS.md`), items marked [live] pending |
| 1 Integration PoC | Auth, OTP, sessions, logout, list shares/folders, download, denial, expiry | **Built + unit-tested**; live two-account verification pending |
| 2 Foundation | Frontend, backend, auth screens, SQLite, Docker, logging, health checks | **Mostly done** in this prototype |
| 3 File manager | **Done (v0.2.0):** chunked resumable upload (staged, then streamed to `SYNO.FileStation.Upload`), drag-and-drop, create folder, rename, copy, move, delete (DSM background tasks with progress and cancel), zip download of folders/selections, DSM search, multi-select and bulk actions, conflict handling (Replace) | Built + tested against the fake DSM; **live check on the DS223 pending** |
| 4 Previews & extras | **Done:** thumbnails, picture viewer, video/audio streaming with seeking, loop, slideshow, favourites, recently opened. PDF, text, Markdown, CSV, Office, EPUB, zip and HEIC previews. Planned: DSM-native share links (`SYNO.FileStation.Sharing`, only after the two-account permission test passes), storage view, folder upload | In progress |
| 5 Production polish | Accessibility audit, mobile refinements, performance testing with large folders, backup/restore docs, multi-arch image publishing, update procedure | Planned |

Deferred decisions:
- Trusted-device 2FA (`enable_device_token`): where to keep the device id (per browser, encrypted) and how to revoke.
- Preview isolation strategy (separate origin vs. CSP sandbox + re-encoding).
- Pre-built arm64 images on GHCR vs. building on the NAS.
