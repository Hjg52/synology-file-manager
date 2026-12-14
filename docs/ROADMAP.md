# Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 Research | DSM Auth/File Station/Cloudflare findings | **Done** (`PHASE0_FINDINGS.md`), items marked [live] pending |
| 1 Integration PoC | Auth, OTP, sessions, logout, list shares/folders, download, denial, expiry | **Built + unit-tested**; live two-account verification pending |
| 2 Foundation | Frontend, backend, auth screens, SQLite, Docker, logging, health checks | **Mostly done** in this prototype |
| 3 File manager | Upload (streamed multipart), create folder, rename, move, copy, delete (DSM background tasks), real search, multi-select, bulk ops, drag-and-drop | Next, after live tests pass |
| 4 Previews & extras | **Done:** thumbnails, picture viewer, video/audio streaming with seeking, loop, slideshow. Planned: PDF preview (sandboxed), favourites, recents, DSM-native share links (`SYNO.FileStation.Sharing`), storage view | In progress |
| 5 Production polish | Accessibility audit, mobile refinements, performance testing with large folders, backup/restore docs, multi-arch image publishing, update procedure | Planned |

Deferred decisions:
- Trusted-device 2FA (`enable_device_token`): where to keep the device id (per browser, encrypted) and how to revoke.
- Preview isolation strategy (separate origin vs. CSP sandbox + re-encoding).
- Pre-built arm64 images on GHCR vs. building on the NAS.
