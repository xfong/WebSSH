#!/usr/bin/env bash
# scripts/release.sh — gives the current commit the next release version.
#
# Versions have the form yyyy.mm.ddbN: the date of the release and the
# number of the release on that day. 2026.12.22b2 is the second release made
# on 22 December 2026. The date is today's in the time zone of this machine,
# or in $TZ if set (e.g. TZ=Asia/Singapore bash scripts/release.sh).
#
# The script writes the new version to VERSION, commits it and tags the commit
# with it. It does not push; it prints the command to do so.
#
# Usage: bash scripts/release.sh [--dry-run]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
DRY_RUN=false
[ "${1:-}" = "--dry-run" ] && DRY_RUN=true

if ! git rev-parse --git-dir &>/dev/null; then
  echo "ERROR: $REPO_ROOT is not a git checkout." >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "ERROR: there are uncommitted changes. Commit or stash them first." >&2
  exit 1
fi

TODAY=$(date +%Y.%m.%d)
CURRENT=$(tr -d '[:space:]' < VERSION 2>/dev/null || true)

# Highest release number already used today, from VERSION and from tags (a tag
# may exist without VERSION matching, e.g. a release made on another branch).
LAST=0
for v in "$CURRENT" $(git tag --list "${TODAY}b*"); do
  if [[ "$v" =~ ^${TODAY//./\\.}b([0-9]+)$ ]] && (( 10#${BASH_REMATCH[1]} > LAST )); then
    LAST=$((10#${BASH_REMATCH[1]}))
  fi
done
NEXT="${TODAY}b$((LAST + 1))"

if git rev-parse -q --verify "refs/tags/$NEXT" >/dev/null; then
  echo "ERROR: tag $NEXT already exists." >&2
  exit 1
fi

echo "Current version: ${CURRENT:-none}"
echo "New version:     $NEXT"
if [ "$DRY_RUN" = true ]; then
  echo "(dry run: nothing changed)"
  exit 0
fi

echo "$NEXT" > VERSION
git add VERSION
git commit -q -m "Release $NEXT"
git tag -a "$NEXT" -m "WebSSH $NEXT"

BRANCH=$(git rev-parse --abbrev-ref HEAD)
echo ""
echo "Committed and tagged $NEXT on $BRANCH. To publish it:"
echo "  git push origin $BRANCH $NEXT"
