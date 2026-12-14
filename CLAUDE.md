# CLAUDE.md

Guidance for AI coding sessions on this repository.

## Non-negotiables
- DSM is the only authority for identity and permissions. Never add app-side permission logic, never use a shared/admin DSM session, never mount NAS data into the container, never add a filesystem fallback.
- Never send DSM sid/SynoToken to the browser. Never log passwords, OTPs, sids, tokens or cookie values.
- Every NAS-touching route uses the `requireSession` preHandler and the caller's own `req.appSession.dsm`.
- Validate every browser-supplied path with `DsmPath`/`validateDsmPath`.
- Stream file bodies; never buffer whole files.
- Don't claim permission enforcement works on the real NAS until `docs/TEST_RESULTS.md` live rows are filled in.

## Workflow
- `npm test` (both workspaces), `npm run typecheck`, `npm audit --omit=dev` before committing.
- Backend tests use `backend/test/fakeDsm.ts`; extend it when adding DSM calls, following the official API guide shapes (see `docs/PHASE0_FINDINGS.md`).
- Record decisions in `docs/TECHNICAL_DECISIONS.md`, update `docs/PROJECT_STATUS.md` at the end of each session.
- Target hardware: DS223 (arm64, 2 GB RAM). No native add-ons, no background workers without a reason.

## Layout
- `backend/src/synology/` DSM client + File Station wrapper + error mapping.
- `backend/src/sessions/`, `backend/src/security/`, `backend/src/routes/`.
- `frontend/src/api/client.ts` is the only frontend module that calls the backend.
