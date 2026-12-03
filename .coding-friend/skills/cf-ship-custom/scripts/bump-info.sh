#!/usr/bin/env bash
# bump-info.sh — Print the release context of LocalChat for /cf-ship.
# Usage: bash bump-info.sh [patch|minor|major]
# One package (package.json), tags v<version> on origin, npm publish by .github/workflows/publish.yml.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
LEVEL="${1:-}"
cd "$REPO_ROOT"

# HTTPS remote: let gh (active account) answer git's credential prompt, never a terminal prompt.
GIT_AUTH=(-c credential.helper= -c 'credential.helper=!gh auth git-credential')
export GIT_TERMINAL_PROMPT=0

git "${GIT_AUTH[@]}" fetch --tags --quiet origin

NAME=$(node -p "require('./package.json').name")
FILE_VER=$(node -p "require('./package.json').version")
TAG=$(git "${GIT_AUTH[@]}" ls-remote --tags origin 'refs/tags/v*' | sed 's|.*refs/tags/||' | grep -v '\^{}' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -1 || true)
NPM_VER=$(npm view "$NAME" version 2>/dev/null || true)

if [ -z "$TAG" ]; then
  STATE="first-release"
  RANGE=""
elif [ "${TAG#v}" != "$FILE_VER" ]; then
  STATE="already-bumped"
  RANGE="$TAG..HEAD"
else
  STATE="bump"
  RANGE="$TAG..HEAD"
fi

echo "=== LocalChat release info ==="
echo "Package:        $NAME"
echo "File version:   $FILE_VER   (package.json)"
echo "Latest tag:     ${TAG:-(none)}"
echo "On npm:         ${NPM_VER:-(not published)}"
echo "State:          $STATE   (bump = raise the version; already-bumped / first-release = changelog + tag only)"
if [ "$STATE" = "first-release" ] && [ -z "$NPM_VER" ]; then
  echo "First publish:  MANUAL. The package is not on npm yet, so trusted publishing (OIDC) cannot work."
  echo "                Stop before tagging and give the user the manual steps (CONTRIBUTING.md, Releasing 1-3)."
fi
echo ""
echo "Commits to release:"
if [ -n "$RANGE" ]; then
  git log "$RANGE" --oneline --no-merges || true
  [ -z "$(git log "$RANGE" --oneline --no-merges)" ] && echo "  (none since $TAG)"
else
  git log --oneline --no-merges
fi
echo ""
echo "Changelog entry for v$FILE_VER: $(grep -qE "^## v${FILE_VER//./\\.} " CHANGELOG.md && echo present || echo missing)"
echo "Working tree:"
git status --short | sed 's/^/  /'
[ -z "$(git status --short)" ] && echo "  (clean)"
echo ""
[ -n "$LEVEL" ] && echo "Requested level: $LEVEL" || echo "Bump level: (not given: decide from the commits, default patch)"
echo "Bump script:    bash .coding-friend/skills/cf-ship-custom/scripts/bump.sh <new_version>"
