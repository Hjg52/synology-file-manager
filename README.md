# Synology File Manager

A self-hosted web file manager for a Synology NAS. You sign in with your **existing DSM account**, and every file operation runs through Synology's own **File Station API as you**, so DSM stays the single authority for who can see and change what.

> Status: first prototype (phase 0/1). Sign-in (including 2-step codes), browsing and downloads work and are tested against a DSM test double. **Not yet verified on a real NAS.** See [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md).

## How it works

```
Browser → Cloudflare Access → Cloudflare Tunnel → this app (Docker) → DSM Web API → NAS storage
```

- No separate user database or passwords: DSM authenticates you (`SYNO.API.Auth`).
- No NAS folders are mounted into the container: all file access uses `SYNO.FileStation.*` with your own DSM session.
- Your DSM session id never reaches the browser; the app keeps it server-side, encrypted.

Details: [Architecture](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md) · [Phase 0 findings](docs/PHASE0_FINDINGS.md) · [API](docs/API.md) · [Decisions](docs/TECHNICAL_DECISIONS.md) · [Roadmap](docs/ROADMAP.md)

## Run locally (development)

Requirements: Node 22.13+ (24 recommended), access to your DSM from your computer.

```bash
npm install
cp .env.example backend/.env    # then edit: DSM_URL, SESSION_SECRET, and COOKIE_SECURE=false (plain http)
# terminal 1: API on :8080 (loads backend/.env automatically)
npm run dev:backend
# terminal 2: UI on :5173 (proxies /api to :8080)
npm run dev:frontend
```

Open http://localhost:5173. If something is missing, the app shows a **Connection check** page at `/setup`.

No NAS handy? `npx tsx backend/test/runFakeDsm.ts` starts a **test fixture** that mimics DSM's API with dummy users (`alice/alice-pw`, `bob/bob-pw`, `carol/carol-pw` + code `123456`). Point `DSM_URL` at it. It is never part of the Docker image.

## Test

```bash
npm test            # backend + frontend
npm run typecheck
npm audit --omit=dev
```

Live checks on your NAS with two accounts: `node scripts/live-permission-test.mjs --url http://<nas-ip>:8090 --restricted-path /<folder B can't read> --file /<that folder>/<file>`.

## Deploy to Synology

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): copy the repo to the NAS, create `.env` from `.env.example`, create a Container Manager **Project** from `docker-compose.yml`, then add `files.<your-domain>` to your existing Cloudflare Tunnel and protect it with Cloudflare Access.

Configuration reference: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Repository layout

```
backend/    Fastify + TypeScript API (DSM client, sessions, security, routes, tests)
frontend/   React + Vite + Tailwind UI
docker/     Dockerfile
docs/       Architecture, security, deployment, decisions, status, test results
scripts/    Live verification script
tests/      Pointers to the test suites
```
