#!/usr/bin/env bash
# Starts a controller image with a throwaway key and checks that it serves, has its database, can
# hash a password, encode video and detect people. CI runs it on every build, the release workflow before it
# publishes. Usage: controller/scripts/smoke-test-image.sh <image> [platform]
set -euo pipefail

image=${1:?usage: smoke-test-image.sh <image> [platform]}
platform=${2:-}
name=pk-smoke-$$
here=$(cd "$(dirname "$0")" && pwd)

key=$(openssl genpkey -algorithm ed25519 | openssl pkey -pubout -outform DER | base64 -w0)
docker run -d --name "$name" -p 127.0.0.1::8470 ${platform:+--platform "$platform"} \
  -e PK_PUBLIC_URL=http://127.0.0.1:8470 -e PK_ALLOW_INSECURE_HTTP=true \
  -e "PK_ARTIFACT_PUBLIC_KEY=ed25519:$key" \
  -e 'PK_ADMIN_PASSWORD_HASH=scrypt:32768:8:3:AAAAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' \
  "$image" >/dev/null
trap 'docker logs "$name"; docker rm -f "$name" >/dev/null' EXIT
url=http://$(docker port "$name" 8470/tcp | head -1)

# Another architecture runs emulated, and starts slower.
for _ in $(seq 1 120); do curl -fsS "$url/healthz" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "$url/healthz" | grep '"ok":true'
test "$(curl -s -o /dev/null -w '%{http_code}' "$url/login")" = 200
docker exec "$name" ls -l /data/panelkeeper.db
# The command the guides give for making the admin password's hash.
echo 'a long password' | docker exec -i "$name" \
  node --conditions=panelkeeper-source scripts/hash-password.ts | grep 'scrypt:32768:8:3:'
docker exec "$name" ffmpeg -hide_banner -encoders | grep libx264
for check in check-video.ts check-detect.ts; do
  docker cp "$here/$check" "$name:/app/controller/scripts/"
  docker exec "$name" node --conditions=panelkeeper-source "scripts/$check"
done
echo "smoke test passed: $image ${platform:-}"
