#!/usr/bin/env bash
# bump.sh — Set the LocalChat version in package.json.
# Usage: bash bump.sh <new_version>   (semver, e.g. 0.2.0)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
NEW_VERSION="${1:-}"

if ! [[ "$NEW_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Usage: bash bump.sh <new_version>   (semver, e.g. 0.2.0)"
  exit 1
fi

# Only the top-level "version" line (2-space indent), all other formatting kept.
sed -i '' -E "s/^  \"version\": \"[0-9]+\.[0-9]+\.[0-9]+\"/  \"version\": \"$NEW_VERSION\"/" "$REPO_ROOT/package.json"
grep -q "^  \"version\": \"$NEW_VERSION\"" "$REPO_ROOT/package.json" || { echo "Error: version line not updated"; exit 1; }
echo "Updated: package.json → $NEW_VERSION"
