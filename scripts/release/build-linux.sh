#!/usr/bin/env bash
# Runs inside the linux.Dockerfile container (scripts/release/release.sh starts it): builds, tests and
# packs one Linux channel from the tree in /work, and copies the packages to /out.
# Usage: build-linux.sh <linux-x64|linux-arm64>
set -euo pipefail
CHANNEL="$1"
cd /work

pnpm install --frozen-lockfile
cargo test --locked --manifest-path desktop/Cargo.toml
node scripts/package-app.mjs --channel "$CHANNEL" --stage-only
node scripts/smoke-sea.mjs dist-app/sea/localchat-server dist/web
ldd "dist-app/stage/$CHANNEL/LocalChat"
node scripts/package-app.mjs --channel "$CHANNEL" --pack-only

find "dist-app/releases/$CHANNEL" -maxdepth 1 -type f ! -name 'assets.*.json' -exec cp {} /out/ \;
