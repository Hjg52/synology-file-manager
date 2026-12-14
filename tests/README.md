# Tests

- Backend unit/integration tests: `backend/test/*.test.ts` (Vitest, run with `npm test -w backend`). They use `backend/test/fakeDsm.ts`, a test-only stand-in for DSM's documented API.
- Frontend tests: `frontend/src/**/*.test.tsx` (Vitest + Testing Library).
- Live verification against a real NAS: `scripts/live-permission-test.mjs` (see `docs/TEST_RESULTS.md`).
