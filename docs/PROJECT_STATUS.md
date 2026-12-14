# Project status

_Last updated: 2026-12-14 (session 1)_

## Where we are
Phase 0 research done. Phase 1 integration and most of Phase 2 foundation are built and pass automated tests against a fake DSM. **Nothing has been run against the real DS223 yet.**

## Working
- Sign in with DSM account (password, plus TOTP 2-step code), sign out, session expiry.
- Shared-folder list, folder browsing (list/grid, sort, filter, breadcrumbs, keyboard nav, properties), single-file download (streamed).
- Setup/diagnostics page, light/dark theme, responsive layout.
- Docker image (read-only, non-root, no NAS mounts), compose file for Container Manager.

## Not done / known gaps
- Live verification (see TEST_RESULTS L1-L15).
- Upload, create/rename/move/copy/delete, server-side search, multi-select: Phase 3.
- Previews, sharing, favourites: Phase 4.
- Trusted-device 2FA skip.

## Next step
Deploy to the NAS and run `scripts/live-permission-test.mjs` with two accounts. Then start Phase 3 with uploads (streamed multipart to `SYNO.FileStation.Upload`).

## Resume notes for future sessions
- Repo layout: npm workspaces `backend/` (Fastify) and `frontend/` (Vite React).
- Run tests: `npm test`. Typecheck: `npm run typecheck`.
- Fake DSM for UI work: `npx tsx backend/test/runFakeDsm.ts` (test fixture only).
- Decisions log: `docs/TECHNICAL_DECISIONS.md`.
