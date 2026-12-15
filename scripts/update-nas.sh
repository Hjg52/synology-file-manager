#!/bin/sh
# Update the app on the NAS to the latest code on GitHub, keeping your .env.
#
# Usage (over SSH on the NAS):
#   sudo sh /volume1/docker/synology-file-manager/scripts/update-nas.sh
#
# It asks for a GitHub token with read access to the private repository
# (fine-grained token, Contents: read). The token is used for this one
# download only: it is not saved, printed or written to the command line.
# Settings can be overridden with environment variables (see below).
set -eu

APP_DIR="${APP_DIR:-/volume1/docker/synology-file-manager}"
REPO="${REPO:-Hjg52/synology-file-manager}"
REF="${REF:-main}"
PROJECT="${PROJECT:-file-access}"   # Container Manager project name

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
# Pass the token through a header file so it never appears in `ps` output.
printf 'Authorization: Bearer %s\n' "$GITHUB_TOKEN" > "$tmp/auth"
chmod 600 "$tmp/auth"
echo "Downloading $REPO@$REF ..."
curl -fsSL -H @"$tmp/auth" -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/$REPO/tarball/$REF" -o "$tmp/src.tgz"
rm -f "$tmp/auth"
mkdir "$tmp/src"
tar -xzf "$tmp/src.tgz" -C "$tmp/src" --strip-components=1

# Replace the code folders wholesale (so deleted files don't linger), then
# copy the rest over. .env and anything else not in the repo are left alone.
for d in backend frontend docker docs scripts tests .github; do
  rm -rf "${APP_DIR:?}/$d"
done
cp -a "$tmp/src/." "$APP_DIR/"
echo "Code updated to $(tar -tzf "$tmp/src.tgz" | head -1 | cut -d/ -f1)."

echo "Rebuilding (this takes a few minutes on a DS223) ..."
docker compose -p "$PROJECT" down
docker compose -p "$PROJECT" up -d --build
sleep 5
docker logs --tail 15 synology-file-manager
echo "Done. Check the app, then open /setup if anything looks wrong."
