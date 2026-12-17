#!/usr/bin/env bash
# Takes the Panels widget's screenshots for the website and the guides (screenshots.html says
# what they show) with headless Chrome, and trims them with ImageMagick.
# Usage: homey-app/artwork/screenshots.sh [path to chrome]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="$repo/docs/images"

chrome="${1:-}"
if [ -z "$chrome" ]; then
  for c in google-chrome chromium chromium-browser; do
    if command -v "$c" >/dev/null 2>&1; then chrome="$c"; break; fi
  done
fi
[ -n "$chrome" ] || { echo "No Chrome found; pass its path." >&2; exit 1; }
command -v convert >/dev/null || { echo "Needs ImageMagick's convert." >&2; exit 1; }

# The widget is loaded into the page, so it needs a web server, not file://.
port=8491
python3 -m http.server "$port" --bind 127.0.0.1 --directory "$repo" >/dev/null 2>&1 &
server=$!
trap 'kill $server' EXIT
sleep 1

tmp="$(mktemp -d)"
shot() { # <hash> <background> <out>
  "$chrome" --headless=new --disable-gpu --hide-scrollbars \
    --force-device-scale-factor=2 --virtual-time-budget=4000 --window-size=560,900 \
    --screenshot="$tmp/$1.png" "http://127.0.0.1:$port/homey-app/artwork/screenshots.html#$1" \
    >/dev/null 2>&1
  # Down to the card, then 24 px of the dashboard's ground around it (48 at scale 2).
  convert "$tmp/$1.png" -fuzz 2% -trim +repage -bordercolor "$2" -border 48 "$3"
  echo "$3"
}
shot pictures '#eef1f1' "$out/homey-widget.png"
shot list '#0b0f10' "$out/homey-widget-list.png"
rm -rf "$tmp"
