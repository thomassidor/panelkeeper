#!/usr/bin/env bash
# Renders the forum pictures (README.md) with headless Chrome, as JPEGs at 2400 × 1350.
# Usage: docs/promo/render.sh [path to chrome]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
chrome="${1:-}"
if [ -z "$chrome" ]; then
  for c in google-chrome chromium chromium-browser; do
    if command -v "$c" >/dev/null 2>&1; then chrome="$c"; break; fi
  done
fi
[ -n "$chrome" ] || { echo "No Chrome found; pass its path." >&2; exit 1; }
command -v convert >/dev/null || { echo "Needs ImageMagick's convert." >&2; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
for name in 1-header 2-homey 3-panelkeeper 4-teaser; do
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
    --virtual-time-budget=3000 --window-size=1200,675 --screenshot="$tmp/$name.png" \
    "file://$here/$name.html" >/dev/null 2>&1
  convert "$tmp/$name.png" -strip -quality 88 "$here/$name.jpg"
  echo "$here/$name.jpg"
done
