#!/bin/sh
# Update the app on the NAS to the latest version, keeping your .env.
#
# Usage (over SSH on the NAS):
#   sudo sh /volume1/docker/synology-file-manager/scripts/update-nas.sh
#
# What it does:
#  1. Downloads branch "nas-build": the latest main plus the prebuilt app
#     (bundle/sfm-bundle.tar.gz, published by scripts/publish-nas-build.sh).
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
REF="${REF:-nas-build}"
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

echo "Downloading $REF ..."
if ! gh -H "Accept: application/vnd.github+json" "$API/tarball/$REF" -o "$tmp/src.tgz"; then
  echo "Download failed. Check the token has Contents: read on $REPO." >&2
  exit 1
fi
rm -f "$tmp/auth"
mkdir "$tmp/src"
tar -xzf "$tmp/src.tgz" -C "$tmp/src" --strip-components=1
tar -tzf "$tmp/src/bundle/sfm-bundle.tar.gz" ./dist/index.js >/dev/null 2>&1 \
  || { echo "The download has no complete prebuilt app (bundle/sfm-bundle.tar.gz); nothing was changed." >&2; exit 1; }

# Replace the code folders wholesale (so deleted files don't linger), then
# copy the rest over. .env, update.sh and anything else not in the repo stay.
for d in backend frontend docker docs scripts tests .github bundle; do
  rm -rf "${APP_DIR:?}/$d"
done
# Copy the contents only: copying "src/." would also stamp the temp folder's
# owner and 0700 mode onto the app folder itself and lock you out of it.
dir_mode=$(stat -c '%a' "$APP_DIR"); dir_owner=$(stat -c '%u:%g' "$APP_DIR")
(cd "$tmp/src" && tar -cf - .) | (cd "$APP_DIR" && tar -xf - --no-same-owner --no-overwrite-dir)
chmod "$dir_mode" "$APP_DIR"; chown "$dir_owner" "$APP_DIR"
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
