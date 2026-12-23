#!/usr/bin/env bash
# Builds the tablets' software for the tool's image (Dockerfile), signed by nobody: the bundled
# Linux agent without an update key, and the Android app without a signature. Every installation
# adds its own. Into dist/software; needs what the two builds need (AGENTS.md, "Commands").
# Usage: tools/tablets/software.sh
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
out=$repo/tools/tablets/dist/software
[ ! -e "$repo/agent-android/keystore.properties" ] ||
  { echo "software.sh: this checkout has a key for the Android app, which would sign it; use another one" >&2; exit 1; }
rm -rf "$out"
mkdir -p "$out/android"

# The build wants a key to put in; this one is thrown away.
key=$(openssl genpkey -algorithm ed25519 | openssl pkey -pubout -outform DER | openssl base64 -A)
(cd "$repo" && PK_UPDATE_PUBLIC_KEY=ed25519:$key pnpm --filter @panelkeeper/agent-linux build --fetch-node)
cp -R "$repo/agent-linux/dist/stage" "$out/linux"
rm "$out/linux/rootfs/opt/panelkeeper/update-key.pem"

(cd "$repo/agent-android" && ./gradlew --build-cache :app:assembleRelease --console=plain)
apk=$repo/agent-android/app/build/outputs/apk/release
cp "$apk/app-release-unsigned.apk" "$apk/output-metadata.json" "$out/android/"
grep -q '"outputFile": "app-release-unsigned.apk"' "$out/android/output-metadata.json"
echo "tablets' software $(cat "$out/linux/VERSION"): $out"
