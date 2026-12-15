#!/bin/sh
# Build the prebuilt app bundle (sfm-bundle.tar.gz) used by docker/Dockerfile.bundle.
# Run from the repo root after `npm ci`. CI runs this on every push to main.
set -eu
out=$(mktemp -d)
npm run build
mkdir -p "$out/app" "$out/prod/backend" "$out/prod/frontend"
cp -r backend/dist "$out/app/dist"
cp -r backend/migrations "$out/app/migrations"
cp backend/package.json "$out/app/package.json"
cp -r frontend/dist "$out/app/public"
# Production dependencies only, resolved exactly from the lockfile.
cp package.json package-lock.json "$out/prod/"
cp backend/package.json "$out/prod/backend/"
cp frontend/package.json "$out/prod/frontend/"
(cd "$out/prod" && npm ci --omit=dev --no-audit --no-fund -w backend --include-workspace-root=false --omit=peer --ignore-scripts)
cp -r "$out/prod/node_modules" "$out/app/node_modules"
# Refuse to ship native add-ons: the bundle must run on the DS223's arm64.
if find "$out/app/node_modules" -name '*.node' | grep -q .; then
  echo "Native add-on found in production dependencies; the bundle would not be portable." >&2
  exit 1
fi
git rev-parse HEAD > "$out/app/BUILD_COMMIT" 2>/dev/null || true
tar -czf sfm-bundle.tar.gz -C "$out/app" .
rm -rf "$out"
ls -l sfm-bundle.tar.gz
