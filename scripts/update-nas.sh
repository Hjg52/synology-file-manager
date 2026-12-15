#!/bin/sh
# Update the app on the NAS to the latest version, keeping your .env.
#
# Usage (over SSH on the NAS):
#   sudo sh /volume1/docker/synology-file-manager/scripts/update-nas.sh
#
# What it does:
#  1. Downloads the prebuilt app that GitHub CI publishes for the latest main
#     (release "nas-latest"), plus the matching repository files.
#  2. Builds a runtime-only image from it (seconds; no npm install or
#     compiling on the NAS), then restarts the container.
#
# It asks for a GitHub token with read access to the private repository
# (fine-grained token, Contents: read). The token is used for these downloads
# only: it is not saved, printed, or put on a command line.
# Overrides: APP_DIR, REPO, PROJECT, or GITHUB_TOKEN in the environment.
set -eu

APP_DIR="${APP_DIR:-/volume1/docker/synology-file-manager}"
REPO="${REPO:-Hjg52/synology-file-manager}"
PROJECT="${PROJECT:-file-access}"   # Container Manager project name
TAG="nas-latest"
API="https://api.github.com/repos/$REPO"

cd "$APP_DIR"
[ -f docker-compose.yml ] || { echo "No docker-compose.yml in $APP_DIR; set APP_DIR." >&2; exit 1; }
[ -f .env ] || { echo "No .env in $APP_DIR. Create it from .env.example first." >&2; exit 1; }

if [ -z "${GITHUB_TOKEN:-}" ]; then
  printf "GitHub token for %s (typing is hidden): " "$REPO"
  stty -echo 2>/dev/null || true
  read -r GITHUB_TOKEN
  stty echo 2>/dev/null || true
  echo
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# The token goes to curl through a header file, so it never shows in `ps`.
printf 'Authorization: Bearer %s\n' "$GITHUB_TOKEN" > "$tmp/auth"
chmod 600 "$tmp/auth"
gh() { curl -fsSL -H @"$tmp/auth" -H "X-GitHub-Api-Version: 2022-11-28" "$@"; }

echo "Looking up the latest prebuilt version ..."
if ! gh -H "Accept: application/vnd.github+json" "$API/releases/tags/$TAG" -o "$tmp/release.json"; then
  echo "Couldn't find the '$TAG' release. Check the token, or wait a few minutes if GitHub is still building after a push." >&2
  exit 1
fi
asset=$(tr -d '\n' < "$tmp/release.json" | grep -o '"url": *"https://api.github.com/repos/[^"]*/releases/assets/[0-9]*"' | head -1 | sed 's/.*"\(https[^"]*\)"$/\1/')
[ -n "$asset" ] || { echo "The '$TAG' release has no app bundle yet. Try again in a few minutes." >&2; exit 1; }

echo "Downloading ..."
gh -H "Accept: application/vnd.github+json" "$API/tarball/$TAG" -o "$tmp/src.tgz"
gh -H "Accept: application/octet-stream" "$asset" -o "$tmp/sfm-bundle.tar.gz"
rm -f "$tmp/auth"
tar -tzf "$tmp/sfm-bundle.tar.gz" ./dist/index.js >/dev/null 2>&1 || { echo "The downloaded bundle looks incomplete; nothing was changed." >&2; exit 1; }
mkdir "$tmp/src"
tar -xzf "$tmp/src.tgz" -C "$tmp/src" --strip-components=1

# Replace the code folders wholesale (so deleted files don't linger), then
# copy the rest over. .env, update.sh and anything else not in the repo stay.
for d in backend frontend docker docs scripts tests .github bundle; do
  rm -rf "${APP_DIR:?}/$d"
done
cp -a "$tmp/src/." "$APP_DIR/"
mkdir -p "$APP_DIR/bundle"
cp "$tmp/sfm-bundle.tar.gz" "$APP_DIR/bundle/sfm-bundle.tar.gz"
echo "Code updated to $(tar -tzf "$tmp/src.tgz" | head -1 | cut -d/ -f1)."

export SFM_DOCKERFILE=docker/Dockerfile.bundle
echo "Building the image (under a minute) ..."
docker compose -p "$PROJECT" build

# A container with our fixed name from another compose project would block `up`.
owner=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' synology-file-manager 2>/dev/null || echo none)
if [ "$owner" != "none" ] && [ "$owner" != "$PROJECT" ]; then
  echo "Removing an old container that belongs to project '$owner' ..."
  docker rm -f synology-file-manager >/dev/null
fi

echo "Restarting ..."
docker compose -p "$PROJECT" up -d
sleep 8
docker logs --tail 15 synology-file-manager
echo "Done. Open the app; if anything looks wrong, check /setup."
