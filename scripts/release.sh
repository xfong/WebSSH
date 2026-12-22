#!/usr/bin/env bash
# scripts/release.sh — gives the current commit the next release version.
#
# Versions have the form yyyy.mm.ddbN: the date of the release and the
# number of the release on that day. 2026.12.22b2 is the second release made
# on 22 December 2026. The date is today's in the time zone of this machine,
# or in $TZ if set (e.g. TZ=Asia/Singapore bash scripts/release.sh).
#
# The script writes the new version to VERSION, commits it, and creates a
# branch named after the version at that commit: the release branch, which is
# how setup.sh recognises a release build. It does not push; it prints the
# command to do so.
#
# Usage: bash scripts/release.sh [--build N] [--dry-run]
#   --build N   use release number N for today instead of the next free one
#               (refused if that version already exists)
#   --dry-run   show the new version without changing anything
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
DRY_RUN=false
BUILD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=true ;;
    --build)
      BUILD="${2:-}"
      if ! [[ "$BUILD" =~ ^[1-9][0-9]*$ ]]; then
        echo "ERROR: --build needs a whole number from 1 up." >&2
        exit 1
      fi
      shift ;;
    *) echo "Usage: bash scripts/release.sh [--build N] [--dry-run]" >&2; exit 1 ;;
  esac
  shift
done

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

# Release names already used: local and remote-tracking branches, tags (from
# before release branches), and the branches on GitHub if it can be reached.
used_versions() {
  git for-each-ref --format='%(refname:lstrip=-1)' \
    "refs/heads/${TODAY}b*" "refs/remotes/*/${TODAY}b*" "refs/tags/${TODAY}b*"
  if git remote get-url origin &>/dev/null; then
    local remote
    if remote=$(git ls-remote --heads --tags origin "${TODAY}b*" 2>/dev/null); then
      sed 's#.*/##; s#\^{}$##' <<<"$remote"
    else
      echo "WARNING: could not reach origin; releases that exist only there were not counted." >&2
    fi
  fi
}
USED=$(used_versions | sort -u)

# Highest release number used today, from VERSION and the names above.
LAST=0
for v in "$CURRENT" $USED; do
  if [[ "$v" =~ ^${TODAY//./\\.}b([0-9]+)$ ]] && (( 10#${BASH_REMATCH[1]} > LAST )); then
    LAST=$((10#${BASH_REMATCH[1]}))
  fi
done
NEXT="${TODAY}b$((LAST + 1))"
if [ -n "$BUILD" ]; then
  NEXT="${TODAY}b${BUILD}"
  if (( BUILD <= LAST )); then
    echo "WARNING: release number $BUILD is not above the last one used today ($LAST)." >&2
  fi
fi

if grep -qxF "$NEXT" <<<"$USED"; then
  echo "ERROR: release $NEXT already exists (as a branch or tag)." >&2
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
git branch "$NEXT"

BRANCH=$(git rev-parse --abbrev-ref HEAD)
echo ""
echo "Committed $NEXT on $BRANCH and created release branch $NEXT. To publish both:"
echo "  git push origin $BRANCH refs/heads/$NEXT"
