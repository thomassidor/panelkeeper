#!/usr/bin/env bash
# Starts deploy/https with an image you built, and goes through the first visit: the proxy, the
# one-time code, the password, a tablet's WebSocket. Without a certificate from Let's Encrypt (that
# needs a real name and DNS token): Traefik falls back to its own, self-signed one.
# Usage: deploy/https/test.sh <image>. CI runs it. Needs port 443 free on 127.0.0.1.
set -euo pipefail
image=${1:?usage: test.sh <image>}
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
cp "$here/docker-compose.yml" "$dir/"
cd "$dir"
name=panels.example.com
fail() { echo "deploy/https: FAIL: $*" >&2; exit 1; }

# Compose says what is missing (the first one it finds) before it starts anything.
cp "$here/example.env" .env
said=$(docker compose config 2>&1) && fail "an empty .env was accepted"
grep -E 'put .* in \.env' <<<"$said" || fail "it doesn't say what is missing: $said"

sed -i -e "s/^PANELKEEPER_NAME=.*/PANELKEEPER_NAME=$name/" -e 's/^DUCKDNS_TOKEN=.*/DUCKDNS_TOKEN=x/' \
  -e 's/^ACME_EMAIL=.*/ACME_EMAIL=you@example.com/' .env

# Everyone's browsers and tablets come in on port 443, on every address of the machine.
ports=$(docker compose config proxy | sed -n '/^    ports:/,/^    [a-z]/p')
{ grep -q 'target: 443' <<<"$ports" && grep -q 'published: "443"' <<<"$ports" && ! grep -q host_ip <<<"$ports"; } ||
  fail "the proxy isn't on port 443 of every address: $ports"

# Never ask Let's Encrypt for this made-up name. And open the port on 127.0.0.1 only: some of
# GitHub's runners have a proxy of their own on 127.0.0.2:443, which rules out every address.
cat > docker-compose.override.yml <<'YML'
services:
  proxy:
    extra_hosts: ['acme-v02.api.letsencrypt.org:127.0.0.1']
    ports: !override ['127.0.0.1:443:443']
YML
docker tag "$image" "$(docker compose config --images | grep panelkeeper | head -1)"
cleanup() {
  docker compose logs --tail 40 || true
  docker compose down -v || true
  sudo rm -rf "$dir" 2>/dev/null || true
}
trap cleanup EXIT
docker compose up -d --pull missing
ask() { curl -skS --resolve "$name:443:127.0.0.1" "$@"; }
for _ in $(seq 60); do ask -f "https://$name/healthz" >/dev/null 2>&1 && break; sleep 1; done
ask -f "https://$name/healthz" | grep '"ok":true'

code=$(docker compose logs --no-log-prefix panelkeeper | sed -n 's/^ *2\. enter *//p')
[ -n "$code" ] || fail "no one-time code in the log"
ask -o /dev/null -w '%{http_code}\n' --data-urlencode "code=$code" --data-urlencode 'password=a long password' \
  --data-urlencode 'again=a long password' "https://$name/setup" | grep 303

# A tablet's WebSocket passes the proxy.
{ ask --max-time 5 -i --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "https://$name/agent/ws" || true; } | grep -a '101 Switching Protocols'

# The password outlives the container, and there is no code to find any more.
docker compose up -d --force-recreate panelkeeper
for _ in $(seq 60); do ask -f "https://$name/healthz" >/dev/null 2>&1 && break; sleep 1; done
ask "https://$name/login" | grep 'action="/login"' >/dev/null || fail "it asks for a password again"
echo "deploy/https: passed"
