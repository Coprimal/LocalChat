#!/usr/bin/env bash
# Tray icon from assets/logo.png. Needs ImageMagick 7 (`magick`).
# 44 px fills the macOS menu bar (22 pt) on Retina; Windows and Linux scale it down.
# The status dot is drawn on top at run time (desktop/src/tray.rs).
set -euo pipefail
cd "$(dirname "$0")"
magick ../../assets/logo.png -filter Lanczos -resize 44x44 -strip tray.png
