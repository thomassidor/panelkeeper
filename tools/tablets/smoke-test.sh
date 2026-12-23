#!/usr/bin/env bash
# Goes through setting up the first tablets with the two images, as docs/getting-started.md does up
# to the tablet itself: a new controller, its first password, the command that signs and uploads the
# tablets' software, and the one that builds a Linux USB installer (downloads Ubuntu, 3 GB).
# Usage: tools/tablets/smoke-test.sh <tool image> <controller image> [--no-stick]
set -euo pipefail
tool=${1:?usage: smoke-test.sh <tool image> <controller image> [--no-stick]}
controller=${2:?usage: smoke-test.sh <tool image> <controller image> [--no-stick]}
stick=true
[ "${3:-}" != --no-stick ] || stick=false
fail() { echo "tablet tool: FAIL: $*" >&2; exit 1; }

name=pk-tool-test-$$
dir=$(mktemp -d)
mkdir "$dir/work"
cd "$dir/work"
docker network create "$name" >/dev/null
cleanup() {
  docker logs "$name" || true
  docker rm -f "$name" >/dev/null || true
  docker network rm "$name" >/dev/null || true
  rm -rf "$dir"
}
trap cleanup EXIT
docker run -d --name "$name" --network "$name" -p 127.0.0.1::8470 \
  -e "PK_PUBLIC_URL=http://$name:8470" -e PK_ALLOW_INSECURE_HTTP=true "$controller" >/dev/null
url=http://$(docker port "$name" 8470/tcp | head -1)
for _ in $(seq 60); do curl -fsS "$url/healthz" >/dev/null 2>&1 && break; sleep 1; done

code=$(docker logs "$name" 2>&1 | sed -n 's/^ *2\. enter *//p')
[ -n "$code" ] || fail "no one-time code in the controller's log"
curl -fsS -c "$dir/cookies" -o /dev/null --data-urlencode "code=$code" \
  --data-urlencode 'password=a long password' --data-urlencode 'again=a long password' "$url/setup"
api() { curl -fsS -b "$dir/cookies" -H "Origin: $url" -H 'content-type: application/json' "$@"; }
field() { python3 -c 'import json, sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }
# The command as the admin page gives it, but with the image under test and without a terminal.
command_for() {
  local command
  command=$(api -d "$1" "$url/api/v1/tool-codes" | field command)
  [[ $command == 'docker run --rm -it -v "${PWD}:/work" '*-tablets\ http* ]] || fail "unexpected command: $command"
  echo "${command#*-tablets }"
}
run_tool() {
  # shellcheck disable=SC2086 # the address and the code
  docker run --rm -i --network "$name" -v "$PWD:/work" "$tool" $1
}

args=$(command_for '{"job":"software","platforms":["android","linux"]}')
run_tool "$args" </dev/null
[ "$(stat -c %u panelkeeper-keys/signing.key)" = "$(id -u)" ] || fail "the keys don't belong to who ran the command"
api "$url/api/v1/artifacts" | python3 -c '
import json, sys
found = sorted(a["platform"] for a in json.load(sys.stdin)["artifacts"])
assert found == ["android", "linux"], found'
curl -fsS "$url/agent/android/provision.apk" -o "$dir/app.apk"
docker run --rm --entrypoint apksigner -v "$dir/app.apk:/app.apk:ro" "$tool" verify /app.apk
run_tool "$args" </dev/null && fail "the command worked twice"

if $stick; then
  args=$(command_for '{"job":"stick","label":"Hall","ttlHours":24,"maxUses":1}')
  # Wi-Fi name, password, country, time zone, keyboard, SSH key.
  printf '%s\n' 'Example Wi-Fi' 'not a real password' de '' '' '' | run_tool "$args"
  iso=panelkeeper-installer.iso
  [ "$(stat -c %u $iso)" = "$(id -u)" ] || fail "the installer doesn't belong to who ran the command"
  docker run --rm --entrypoint sh -v "$PWD:/work" -w /tmp "$tool" -c "
    set -e
    xorriso -osirrox on -indev /work/$iso -extract /autoinstall.yaml a.yaml -extract /panelkeeper p 2>/dev/null
    chmod -R u+rwX a.yaml p
    grep -q 'Example Wi-Fi' a.yaml
    ! grep -q 'not a real password' a.yaml
    ! grep -q authorized-keys a.yaml
    grep -q pk_enr_ p/bootstrap.json
    [ \"\$(cat p/ssh)\" = off ]
    tar -xzOf p/agent.tar.gz rootfs/opt/panelkeeper/update-key.pem > key.pem
    openssl pkey -in /work/panelkeeper-keys/signing.key -pubout | cmp - key.pem"
fi
echo "tablet tool: passed"
