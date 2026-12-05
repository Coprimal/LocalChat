#!/usr/bin/env bash
# Builds LocalChat's desktop release on the maintainer's Mac and publishes it as a GitHub Release.
#
#   scripts/release/release.sh build [channel...]   build HEAD (default: all five channels) into
#                                                   dist-app/release/v<version>/<channel>/
#   scripts/release/release.sh check                what publish checks, without publishing
#   scripts/release/release.sh publish              check the five channels, tag v<version> and
#                                                   create the GitHub Release from CHANGELOG.md
#                                                   (a rerun after a failure goes on where it stopped)
#   scripts/release/release.sh clean-windows        after a release: delete the Windows VM's build output
#   scripts/release/release.sh clean-local          after a release: delete this Mac's other builds (every
#                                                   version but the one just published, test and debug builds)
#
# Where each channel builds (see CONTRIBUTING.md, Releasing):
#   osx-arm64  this Mac, signed with the keychain's Developer ID and notarized (package-app.mjs --sign)
#   osx-x64    this Mac under Rosetta: an x64 Node (downloaded once) and Cargo cross-building x86_64
#   linux-*    Docker (scripts/release/linux.Dockerfile, Ubuntu 22.04); linux-x64 runs emulated
#   win-x64    the Windows build VM named by LOCALCHAT_WINDOWS_VM, through VMPal (build-windows.ps1)
# Every channel builds from `git archive HEAD`, never from the working tree, so the tree must be clean.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

NODE_VERSION=24.23.0                # the runtime the sidecar ships (Node 24, scripts/build-sea.mjs)
VPK_VERSION=1.2.161                 # must equal the velopack crate pin in desktop/Cargo.toml
ALL_CHANNELS=(osx-arm64 osx-x64 win-x64 linux-x64 linux-arm64)
VMPAL=${VMPAL:-/Applications/VMPal.app/Contents/Helpers/VMPalMachine.app/Contents/MacOS/VMPalMachine}
GIT_AUTH=(-c credential.helper= -c 'credential.helper=!gh auth git-credential')

VERSION="$(node -p "require('./package.json').version")"
PNPM_VERSION="$(node -p "require('./package.json').packageManager.split('@')[1]")"
TAG="v$VERSION"
OUT="$ROOT/dist-app/release/$TAG"
WORK="$ROOT/dist-app/release/work"
COMMIT="$(git rev-parse HEAD)"

die() { echo "release: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

require_clean() {
  [ -z "$(git status --porcelain)" ] || die "the working tree is not clean (every channel builds from HEAD)"
}

# Cargo's target dir for this repo (the external SSD); the Docker caches live under it too.
target_dir() {
  cargo metadata --no-deps --format-version 1 --manifest-path desktop/Cargo.toml | node -p 'JSON.parse(require("fs").readFileSync(0)).target_directory'
}

# A fresh copy of HEAD in $1.
export_tree() {
  rm -rf "$1" && mkdir -p "$1"
  git archive HEAD | tar -x -C "$1"
}

# Copies a channel's packages (not vpk's assets.*.json) to $OUT/<channel> and records the commit.
collect() {
  local channel="$1" from="$2"
  rm -rf "${OUT:?}/$channel" && mkdir -p "$OUT/$channel"
  find "$from" -maxdepth 1 -type f ! -name 'assets.*.json' -exec cp {} "$OUT/$channel/" \;
  echo "$COMMIT" > "$OUT/$channel.commit"
  # What publish uploads must be what was built: nothing may change these files in between.
  (cd "$OUT/$channel" && shasum -a 256 -- *) > "$OUT/$channel.sha256"
  ls -l "$OUT/$channel"
}

# Node $NODE_VERSION's bin folder for a macOS channel, in NODE_BIN. Not a function returning it in
# "$(...)": bash ignores `set -e` inside command substitutions, so a failed check would go unnoticed.
# osx-arm64: nvm's copy. osx-x64: an x64 copy kept outside nvm (nvm's default must not change),
# downloaded once and checked against nodejs.org's SHA-256 list before it is moved into place.
find_node() {
  if [ "$1" = osx-arm64 ]; then
    NODE_BIN="$HOME/.nvm/versions/node/v$NODE_VERSION/bin"
    [ -x "$NODE_BIN/node" ] || die "Node $NODE_VERSION is not installed with nvm (nvm install $NODE_VERSION)"
    return
  fi
  local dir="$HOME/.local/share/localchat-release/node-v$NODE_VERSION-darwin-x64"
  if [ ! -x "$dir/bin/node" ]; then
    local file="node-v$NODE_VERSION-darwin-x64.tar.gz" tmp
    tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/$file" "https://nodejs.org/dist/v$NODE_VERSION/$file" || die "download of $file failed"
    curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" || die "download of SHASUMS256.txt failed"
    grep " $file\$" "$tmp/SHASUMS256.txt" > "$tmp/sum" || die "$file is not in SHASUMS256.txt"
    (cd "$tmp" && shasum -a 256 -c sum) || die "$file does not match its SHA-256"
    tar -xzf "$tmp/$file" -C "$tmp" || die "could not unpack $file"
    mkdir -p "$(dirname "$dir")"
    rm -rf "$dir"
    mv "$tmp/node-v$NODE_VERSION-darwin-x64" "$dir"
    rm -rf "$tmp"
  fi
  NODE_BIN="$dir/bin"
}

# vpk must equal the velopack crate pin; the Mac uses the global .NET tool.
check_vpk() {
  local got
  got="$(DOTNET_ROLL_FORWARD=Major PATH="$HOME/.dotnet/tools:/usr/local/share/dotnet:$PATH" vpk -h 2>/dev/null | grep -m1 "Velopack CLI")" || true
  [[ "$got" == *"Velopack CLI $VPK_VERSION,"* ]] || die "vpk $VPK_VERSION needed (dotnet tool update -g vpk --version $VPK_VERSION); found: ${got:-none}"
}

# Builds a macOS channel in $WORK/<channel>; extra args prefix the build command.
build_macos() {
  local channel="$1" src="$WORK/$1" target node_bin
  shift
  find_node "$channel"
  node_bin="$NODE_BIN"
  check_vpk
  target="$(target_dir)"
  export_tree "$src"
  mkdir -p "$src/.pnpm-shim"
  # vpk is a .NET global tool (CONTRIBUTING.md, Desktop app).
  (cd "$src" && "$@" /usr/bin/env PATH="$src/.pnpm-shim:$node_bin:$HOME/.dotnet/tools:/usr/local/share/dotnet:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CARGO_TARGET_DIR="$target" CHANNEL="$channel" bash -euo pipefail -c '
      corepack enable --install-directory .pnpm-shim pnpm
      echo "node $(node -v) $(node -p process.arch)"
      # The arch of this Node, not of pnpm: under Rosetta pnpm would install arm64 native bindings.
      pnpm install --frozen-lockfile --os=darwin --cpu="$(node -p process.arch)"
      # Separate commands: set -e ignores a failure on the left of && .
      if [ "$CHANNEL" = osx-arm64 ]; then pnpm typecheck; pnpm test; fi
      # --locked: a stale Cargo.lock fails here instead of being rewritten unseen. osx-x64 runs
      # its x86_64 tests through Rosetta.
      cargo test --locked --manifest-path desktop/Cargo.toml
      node scripts/package-app.mjs --channel "$CHANNEL" --sign
      node scripts/smoke-sea.mjs dist-app/sea/localchat-server dist/web
    ')
  collect "$channel" "$src/dist-app/releases/$channel"
}

build_osx_x64() {
  rustup target add x86_64-apple-darwin >/dev/null
  build_macos osx-x64 /usr/bin/env CARGO_BUILD_TARGET=x86_64-apple-darwin
}

build_linux() {
  local channel="$1" arch="${1#linux-}" platform image target
  platform="linux/$([ "$arch" = x64 ] && echo amd64 || echo arm64)"
  image="localchat-release-linux:$arch"
  target="$(target_dir)/docker-$channel"
  docker build --platform "$platform" -t "$image" -f scripts/release/linux.Dockerfile \
    --build-arg NODE_VERSION="$NODE_VERSION" --build-arg PNPM_VERSION="$PNPM_VERSION" \
    --build-arg VPK_VERSION="$VPK_VERSION" scripts/release
  mkdir -p "$target" "$WORK/$channel"
  rm -rf "${WORK:?}/$channel"/*
  git archive HEAD | docker run --rm -i --platform "$platform" \
    -v "$WORK/$channel:/out" -v "$target:/cache" \
    -e CARGO_TARGET_DIR=/cache/target -e CARGO_HOME=/cache/cargo-home -e npm_config_store_dir=/cache/pnpm-store \
    "$image" bash -c "mkdir -p /work && tar -x -C /work && exec bash /work/scripts/release/build-linux.sh $channel"
  collect "$channel" "$WORK/$channel"
}

windows_vm() {
  WIN_VM="${LOCALCHAT_WINDOWS_VM:-}"
  [ -n "$WIN_VM" ] || die "set LOCALCHAT_WINDOWS_VM to the VMPal name of the Windows build VM"
  [ -x "$VMPAL" ] || die "VMPal not found at $VMPAL"
}

vm_info() {
  "$VMPAL" --cli info "$WIN_VM" --json | node -p "JSON.parse(require('fs').readFileSync(0)).$1"
}

build_windows() {
  local share="$HOME/Downloads/LocalChat-release" vm
  windows_vm
  vm="$WIN_VM"
  WIN_STARTED=""
  # Also when the build fails: the sources leave Downloads, and a VM started here shuts down.
  trap 'rm -rf "$HOME/Downloads/LocalChat-release"; if [ -n "$WIN_STARTED" ]; then "$VMPAL" --cli stop "$WIN_VM"; fi' EXIT
  if [ "$(vm_info state)" != running ]; then
    "$VMPAL" --cli start "$vm" --background --wait
    WIN_STARTED=1
  fi
  "$VMPAL" --cli wait "$vm"
  # The VM sees this Mac's Downloads folder as Z:\Downloads.
  export_tree "$share/src"
  rm -rf "$share/win-x64"
  "$VMPAL" --cli exec "$vm" --timeout 3h -- powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File 'Z:\Downloads\LocalChat-release\src\scripts\release\build-windows.ps1' \
    -Source 'Z:\Downloads\LocalChat-release\src' -Out 'Z:\Downloads\LocalChat-release\win-x64' \
    -Node "C:\Tools\node-v$NODE_VERSION-win-x64" -Vpk "$VPK_VERSION"
  collect win-x64 "$share/win-x64"
  # Done with the VM now, not at the end of the script (the Linux builds still run).
  rm -rf "$share"
  if [ -n "$WIN_STARTED" ]; then "$VMPAL" --cli stop "$vm"; fi
  WIN_STARTED=""
  trap - EXIT
}

# After a release: the VM's disk file does not shrink, so its build output goes (the package caches
# stay). Prints the VM's disk use before and after.
cmd_clean_windows() {
  windows_vm
  [ "$(vm_info state)" = running ] || die "start $WIN_VM first (vmpal start \"$WIN_VM\" --wait)"
  echo "disk used before: $(vm_info diskUsedGB) GB"
  "$VMPAL" --cli exec "$WIN_VM" -- powershell.exe -NoProfile -NonInteractive -Command \
    'Remove-Item -Recurse -Force -ErrorAction SilentlyContinue C:\Build\LocalChat\target, C:\Build\LocalChat\src\node_modules, C:\Build\LocalChat\src\dist, C:\Build\LocalChat\src\dist-app'
  echo "disk used after:  $(vm_info diskUsedGB) GB (the disk file may not shrink; Windows' free space grows)"
}

# After a release: once v<version> is published, every other build on this Mac is an orphan. Deletes
# dist-app/ except dist-app/release/v<version>/ (old versions, work copies, local package:app and
# update-test builds, the staged app, the SEA) and, through cargo sweep, the Mac's Cargo builds
# (debug, test, release, x86_64). Keeps what is not a build: the installed app and its update cache,
# dist/ (the web UI that `node server/cli.ts` serves), Docker images, the Docker channels' Cargo
# caches and the x64 Node.
cmd_clean_local() {
  [ "$(gh release view "$TAG" --json isDraft -q .isDraft 2>/dev/null)" = false ] ||
    die "$TAG is not published on GitHub yet: publish it first (its builds may still be needed)"
  local before entry target
  before="$(du -sk "$ROOT/dist-app" 2>/dev/null | cut -f1)"
  shopt -s nullglob
  for entry in "$ROOT"/dist-app/* "$ROOT"/dist-app/release/*; do
    case "$entry" in
      "$ROOT/dist-app/release" | "$OUT") ;;
      *) echo "delete ${entry#"$ROOT"/}"; rm -rf "$entry" ;;
    esac
  done
  shopt -u nullglob
  echo "dist-app: $((before / 1024)) MB → $(($(du -sk "$ROOT/dist-app" | cut -f1) / 1024)) MB (kept dist-app/release/$TAG)"
  # The target dir is on the external SSD: nothing to sweep when it is unplugged.
  target="$(target_dir)"
  if [ -d "$target" ]; then
    cargo sweep --time 0 desktop
  else
    echo "Cargo target dir $target is not mounted: skipped"
  fi
  if [ -d "$HOME/LocalChatQA/feed" ]; then
    echo "delete ~/LocalChatQA/feed (update test packages)"
    rm -rf "$HOME/LocalChatQA/feed"
  fi
}

cmd_build() {
  require_clean
  local channels=("$@")
  [ ${#channels[@]} -gt 0 ] || channels=("${ALL_CHANNELS[@]}")
  for channel in "${channels[@]}"; do
    step "build $channel ($TAG, ${COMMIT:0:7})"
    case "$channel" in
      osx-arm64) build_macos osx-arm64 ;;
      osx-x64) build_osx_x64 ;;
      linux-x64 | linux-arm64) build_linux "$channel" ;;
      win-x64) build_windows ;;
      *) die "unknown channel $channel" ;;
    esac
  done
  step "built: ${channels[*]} → $OUT"
}

# The architecture `file` must report for a channel's binaries.
expected_arch() {
  case "$1" in
    osx-arm64) echo "arm64" ;;
    osx-x64) echo "x86_64" ;;
    win-x64) echo "x86-64" ;;
    linux-x64) echo "x86-64" ;;
    linux-arm64) echo "aarch64" ;;
  esac
}

check_channel() {
  local channel="$1" dir="$OUT/$1" tmp want
  [ -d "$dir" ] || die "$channel was not built ($dir missing)"
  [ "$(cat "$OUT/$channel.commit" 2>/dev/null)" = "$COMMIT" ] || die "$channel was built from another commit: rebuild it"
  [ "$(cd "$dir" && shasum -a 256 -- * | diff - "$OUT/$channel.sha256" && echo same)" = same ] || die "$channel: the files changed since the build: rebuild it"
  local download
  case "$channel" in
    osx-*) download="LocalChat-$channel-Portable.zip" ;;
    win-*) download="LocalChat-$channel-Setup.exe" ;;
    linux-*) download="LocalChat-$channel.AppImage" ;;
  esac
  for f in "$download" "LocalChat-$VERSION-$channel-full.nupkg" "releases.$channel.json"; do
    [ -f "$dir/$f" ] || die "$channel: $f missing"
  done
  # The binaries must be built for the channel's architecture: the tray and the sidecar inside the
  # package, or for Linux the AppImage (built in a container of that architecture), whose .nupkg holds it.
  want="$(expected_arch "$channel")"
  local bins=()
  tmp="$(mktemp -d)"
  if [[ "$channel" == linux-* ]]; then
    bins=("$dir/$download")
  else
    unzip -q "$dir/LocalChat-$VERSION-$channel-full.nupkg" 'lib/app/*' -d "$tmp"
    while IFS= read -r bin; do bins+=("$bin"); done < <(find "$tmp/lib/app" -type f \( -name LocalChat -o -name LocalChat.exe -o -name localchat-server -o -name localchat-server.exe \))
    [ ${#bins[@]} -eq 2 ] || die "$channel: expected the tray and the sidecar in the package, found ${#bins[@]} binaries"
  fi
  for bin in "${bins[@]}"; do
    file -b "$bin" | grep -q "$want" || die "$channel: $(basename "$bin") is not $want: $(file -b "$bin")"
  done
  rm -rf "$tmp"
  # macOS: Developer ID signature, notarization ticket and Gatekeeper, on the zip users download.
  if [[ "$channel" == osx-* ]]; then
    tmp="$(mktemp -d)"
    ditto -x -k "$dir/$download" "$tmp"
    codesign --verify --deep --strict "$tmp/LocalChat.app"
    xcrun stapler validate "$tmp/LocalChat.app" >/dev/null
    spctl --assess --type execute "$tmp/LocalChat.app"
    rm -rf "$tmp"
  fi
  echo "ok  $channel"
}

cmd_check() {
  step "check the packages"
  for channel in "${ALL_CHANNELS[@]}"; do check_channel "$channel"; done
  local dupes
  dupes="$(find "${ALL_CHANNELS[@]/#/$OUT/}" -type f -exec basename {} \; | sort | uniq -d)"
  [ -z "$dupes" ] || die "duplicate file names: $dupes"
}

cmd_publish() {
  require_clean
  [ "$(git branch --show-current)" = main ] || die "release from main only"
  git "${GIT_AUTH[@]}" fetch origin main --quiet
  [ "$COMMIT" = "$(git rev-parse origin/main)" ] || die "HEAD is not origin/main: push first"
  # A rerun after a failure goes on where it stopped: the tag may be pushed and a draft may exist.
  local remote_tag draft=""
  remote_tag="$(git "${GIT_AUTH[@]}" ls-remote --tags origin "refs/tags/$TAG" | cut -f1)"
  [ -z "$remote_tag" ] || [ "$remote_tag" = "$COMMIT" ] || die "$TAG exists on origin at another commit"
  local view
  if view="$(gh release view "$TAG" --json isDraft -q .isDraft 2>&1)"; then
    [ "$view" = true ] || die "the release $TAG is already published"
    draft=1
  elif [[ "$view" != *"release not found"* ]]; then
    die "gh release view $TAG failed: $view"
  fi

  cmd_check

  # The release notes: this version's section of CHANGELOG.md.
  local notes="$WORK/notes.md"
  mkdir -p "$WORK"
  awk -v tag="$TAG" '
    /^## / { if (found) exit; header=$2; gsub(/[^v0-9.].*/, "", header); if (header == tag) { found=1; next } }
    found { print }
  ' CHANGELOG.md > "$notes"
  [ -s "$notes" ] || die "CHANGELOG.md has no ## $TAG section"

  if [ -z "$remote_tag" ]; then
    step "tag $TAG"
    git rev-parse -q --verify "refs/tags/$TAG" >/dev/null || git tag "$TAG"
    [ "$(git rev-parse "$TAG^{commit}")" = "$COMMIT" ] || die "the local tag $TAG is not HEAD"
    git "${GIT_AUTH[@]}" push origin "refs/tags/$TAG"
  fi

  # A draft first: installed apps never see a feed with some files still missing.
  step "create the release (draft, then published)"
  local files=()
  for channel in "${ALL_CHANNELS[@]}"; do files+=("$OUT/$channel"/*); done
  if [ -n "$draft" ]; then
    gh release upload "$TAG" --clobber "${files[@]}"
  else
    gh release create "$TAG" --verify-tag --draft --title "$TAG" --notes-file "$notes" "${files[@]}"
  fi
  # Publish only a draft that holds exactly the built files.
  local want got
  want="$(for f in "${files[@]}"; do basename "$f"; done | sort)"
  got="$(gh release view "$TAG" --json assets -q '.assets[].name' | sort)"
  [ "$want" = "$got" ] || die "the draft $TAG does not hold exactly the built files: run publish again"
  gh release edit "$TAG" --draft=false --latest
  gh release view "$TAG" --json url,assets -q '.url, (.assets | length | tostring) + " assets"'
}

case "${1:-}" in
  build) shift; cmd_build "$@" ;;
  check) cmd_check ;;
  publish) cmd_publish ;;
  clean-windows) cmd_clean_windows ;;
  clean-local) cmd_clean_local ;;
  *) sed -n '2,19p' "$0"; exit 1 ;;
esac
