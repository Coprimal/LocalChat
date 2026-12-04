#!/usr/bin/env bash
# Tray and app icons from assets/logo.png (1024 px). Needs ImageMagick 7 (`magick`); the .icns needs
# macOS `iconutil`.
# Tray: 44 px fills the macOS menu bar (22 pt) on Retina; Windows and Linux scale it down.
# The status dot is drawn on top at run time (desktop/src/tray.rs).
set -euo pipefail
cd "$(dirname "$0")"
logo=../../assets/logo.png
magick "$logo" -filter Lanczos -resize 44x44 -strip tray.png

# macOS bundle icon (Info.plist CFBundleIconFile).
iconset="$(mktemp -d)/LocalChat.iconset"
trap 'rm -rf "$(dirname "$iconset")"' EXIT
mkdir "$iconset"
for size in 16 32 128 256 512; do
  magick "$logo" -filter Lanczos -resize "${size}x${size}" -strip "$iconset/icon_${size}x${size}.png"
  magick "$logo" -filter Lanczos -resize "$((size * 2))x$((size * 2))" -strip "$iconset/icon_${size}x${size}@2x.png"
done
iconutil -c icns -o LocalChat.icns "$iconset"

# Windows (vpk --icon) and Linux AppImage (vpk --icon) icons.
magick "$logo" -filter Lanczos -strip -define icon:auto-resize=256,128,64,48,32,24,16 LocalChat.ico
magick "$logo" -filter Lanczos -resize 512x512 -strip app.png
