#!/usr/bin/env bash
# Renders images.html to the Homey app's store and driver images, and the widget previews, with
# headless Chrome.
# Usage: homey-app/artwork/render.sh [path to chrome]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
app="$(dirname "$here")"

chrome="${1:-}"
if [ -z "$chrome" ]; then
  for c in google-chrome chromium chromium-browser \
    "/c/Program Files/Google/Chrome/Application/chrome.exe" \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; do
    if command -v "$c" >/dev/null 2>&1 || [ -x "$c" ]; then chrome="$c"; break; fi
  done
fi
[ -n "$chrome" ] || { echo "No Chrome found; pass its path." >&2; exit 1; }

page="$here/images.html"
if command -v cygpath >/dev/null 2>&1; then page="$(cygpath -m "$page")"; fi

# The page is drawn 1000 px wide; the scale factor makes the smaller sizes (Chrome won't open a
# window as small as 75 px).
shot() { # <hash> <height at 1000 wide> <scale> <out>
  local out="$4"
  if command -v cygpath >/dev/null 2>&1; then out="$(cygpath -m "$out")"; fi
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor="$3" \
    --default-background-color=00000000 \
    --virtual-time-budget=3000 --window-size="1000,$2" --screenshot="$out" \
    "file:///${page#/}#$1" >/dev/null 2>&1
  echo "$4"
}

shot app 700 0.25 "$app/assets/images/small.png"
shot app 700 0.5 "$app/assets/images/large.png"
shot app 700 1 "$app/assets/images/xlarge.png"
shot driver-tiny 1000 0.075 "$app/drivers/panel/assets/images/small.png"
shot driver 1000 0.5 "$app/drivers/panel/assets/images/large.png"
shot driver 1000 1 "$app/drivers/panel/assets/images/xlarge.png"
shot preview-light 1000 1.024 "$app/widgets/panels/preview-light.png"
shot preview-dark 1000 1.024 "$app/widgets/panels/preview-dark.png"
