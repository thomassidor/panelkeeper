#!/usr/bin/env bash
# Installs the Panelkeeper installer ISO into a QEMU VM and checks the result comes online.
# Run this (and see it pass) before putting an installer on a USB stick.
#
#   ./test-vm.sh --iso ubuntu-24.04.5-live-server-amd64.iso [--keep]
#   ./test-vm.sh --iso ubuntu-24.04.5-live-server-amd64.iso --wifi
#   ./test-vm.sh --iso ubuntu-24.04.5-live-server-amd64.iso --no-ssh
#   ./test-vm.sh --iso ubuntu-24.04.5-live-server-amd64.iso --cancel
#   ./test-vm.sh --iso ubuntu-24.04.5-live-server-amd64.iso --update
#   ./test-vm.sh --saved --update
#
# --wifi installs over Wi-Fi instead of Ethernet: a simulated access point and Wi-Fi card inside
# the VM (mac80211_hwsim), with the VM's wired network only reachable through that access point.
#
# --no-ssh installs as the tablet tool does when no SSH key is given: no key, PK_SSH=off. It ends
# once the kiosk shows its page and SSH turns out to be off, as the later steps log in over SSH.
#
# --update then also updates the installed system through the controller (test/vm-update.sh): a
# good update, two broken ones and a power cut that must undo themselves, and one while it's off.
#
# --saved skips the install and boots (a copy of) the system the last full run installed, enrolled
# anew. Minutes faster for trying the steps after the install, such as --update; it doesn't test
# the installer, so a full run must still pass before an installer goes on a USB stick.
#
# --cancel checks the other answer instead: nobody confirms, so after the 10-minute countdown the
# VM must power off by itself with its disk still blank.
#
# What it does:
#   1. starts a throwaway controller in this machine (the demo, in memory) on 127.0.0.1:8470;
#      the VM reaches it as http://10.0.2.2:8470 through QEMU user-mode networking
#   2. builds an installer ISO for it with a fresh enrollment token (never into out/)
#   3. boots it as a USB stick in QEMU (UEFI, virtio disk, Ethernet only: tests the wired path), confirms the
#      wipe the way a person would (holds a key down for 4 s; screenshot in out/vm/confirm.png)
#      and lets the install run until the VM powers off
#   4. boots the installed disk and waits until the device is online in the controller
#   5. checks the kiosk shows the configured page, and saves what Chrome renders (via the agent)
#      to out/vm/page.jpg and the VM's display (QMP) to out/vm/screen.png
# Fails if the device isn't online within 20 minutes of the start (install and first boot together).
#
# Needs (Linux or WSL2 with KVM): qemu-system-x86 qemu-utils ovmf xorriso python3 openssl
# ssh-keygen, membership of the kvm group, and the agent tarball with its Node runtime
# (pnpm --filter @panelkeeper/agent-linux build --fetch-node).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
iso=''
keep=false
cancel=false
wifi=false
no_ssh=false
update=false
use_saved=false
deadline_s=$((20 * 60))
while [ $# -gt 0 ]; do
  case $1 in
    --iso) iso=${2:?}; shift 2 ;;
    --keep) keep=true; shift ;;
    --cancel) cancel=true; shift ;;
    --wifi) wifi=true; shift ;;
    --no-ssh) no_ssh=true; shift ;;
    --update) update=true; shift ;;
    --saved) use_saved=true; shift ;;
    *) echo "usage: $0 (--iso <ubuntu-server.iso> | --saved) [--wifi] [--update] [--keep | --cancel] | --iso <ubuntu-server.iso> --no-ssh" >&2; exit 2 ;;
  esac
done
die() { echo "test-vm: FAIL: $*" >&2; exit 1; }
say() { printf '[%4ds] %s\n' $((SECONDS)) "$*"; }
if $no_ssh && { $use_saved || $wifi || $update; }; then
  die "--no-ssh can't be combined with --saved, --wifi or --update: they need SSH"
fi
if $use_saved; then
  $cancel && die "--cancel tests the installer; it can't use --saved"
else
  [ -f "$iso" ] || die "no ISO given (--iso)"
fi
for t in qemu-system-x86_64 qemu-img xorriso python3 openssl ssh-keygen curl; do
  command -v $t >/dev/null || die "needs $t (sudo apt install qemu-system-x86 qemu-utils ovmf xorriso)"
done
[ -w /dev/kvm ] || die "no access to /dev/kvm (sudo usermod -aG kvm \$USER, then restart WSL)"
ovmf_code=/usr/share/OVMF/OVMF_CODE_4M.fd
ovmf_vars=/usr/share/OVMF/OVMF_VARS_4M.fd
[ -f "$ovmf_code" ] || die "needs OVMF (sudo apt install ovmf)"
node=$(ls "$repo"/agent-linux/dist/cache/node-v*-linux-x64/bin/node 2>/dev/null | tail -n1 || true)
[ -x "$node" ] || die "no Linux Node runtime; run: pnpm --filter @panelkeeper/agent-linux build --fetch-node"
tarball=$repo/agent-linux/dist/panelkeeper-agent-linux-x64.tar.gz
[ -f "$tarball" ] || die "no agent tarball at $tarball"

# The disk image and QMP socket live on a Linux filesystem (WSL's /mnt drives are slow for the
# disk and can't hold Unix sockets); logs and screenshots are copied to out/vm at the end.
work=${PK_VM_WORK:-$HOME/.cache/panelkeeper-test-vm}
# The last full run's installed system (before its first boot), for --saved.
saved=$work-saved
results=$here/out/vm
# PK_VM_WORK may point anywhere, so this only deletes a directory this script made: one with its
# marker in it, or with the default name (older runs made those without a marker).
marker=.panelkeeper-test-vm
fresh() {
  local d
  [ -n "$1" ] || die "no directory to make afresh"
  d=$(realpath -m -- "$1")
  case $d in / | "$(realpath -m -- "$HOME")") die "won't delete $d (PK_VM_WORK=${PK_VM_WORK:-})" ;; esac
  if [ -e "$d" ]; then
    case $(basename "$d") in
      panelkeeper-test-vm | panelkeeper-test-vm-saved) ;;
      *) [ -f "$d/$marker" ] || die "won't delete $d: test-vm.sh didn't make it. Set PK_VM_WORK to a new directory." ;;
    esac
    rm -rf -- "$d"
  fi
  mkdir -p -- "$d"
  touch -- "$d/$marker"
}
if $use_saved; then
  [ -f "$saved/disk.qcow2" ] || die "no saved system in $saved; run once without --saved"
  [ "$tarball" -nt "$saved/disk.qcow2" ] &&
    say "note: the saved system has an older agent than $tarball (updates still use the new one)"
fi
fresh "$work"
rm -rf "$results"
mkdir -p "$results"
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  cp "$work"/*.log "$work"/*.png "$work"/*.jpg "$work"/device.json "$results"/ 2>/dev/null || true
}
trap cleanup EXIT

say "starting a throwaway controller"
port=8470
curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && die "something already listens on :$port"
# The VM's SSH forward; a previous test VM that is still shutting down holds it.
(exec 3<>/dev/tcp/127.0.0.1/2222) 2>/dev/null && die "something already listens on :2222 (another test VM still running?)"
openssl genpkey -algorithm ed25519 -out "$work/update-signing.key"
openssl pkey -in "$work/update-signing.key" -pubout -out "$work/update-key.pem"
(cd "$repo/controller" && PK_ARTIFACT_PUBLIC_KEY="ed25519:$(grep -v -- --- "$work/update-key.pem" | tr -d '\n')" \
  PK_DEMO_DEVICES=0 PK_PORT=$port PK_PUBLIC_URL=http://10.0.2.2:$port \
  exec "$node" --conditions=panelkeeper-source scripts/demo.ts) >"$work/controller.log" 2>&1 &
pids+=($!)
for _ in $(seq 60); do curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
api_token=$(sed -n 's/^ *API token: *//p' "$work/controller.log")
[ -n "$api_token" ] || { cat "$work/controller.log"; die "controller didn't start"; }
api() { curl -fsS -H "authorization: Bearer $api_token" -H 'content-type: application/json' "$@"; }
enroll=$(api -X POST -d '{"label":"test-vm","platform":"linux"}' "http://127.0.0.1:$port/api/v1/enrollment-tokens" |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')

if ! $use_saved; then
say "building the installer ISO"
ssh-keygen -q -t ed25519 -N '' -C test-vm -f "$work/ssh_key"
cat >"$work/test.env" <<ENV
PK_HOSTNAME=panel-test-vm
PK_DEVICE_NAME="Test VM"
PK_ADMIN_USER=pkadmin
PK_ADMIN_SSH_PUBKEY="$(cat "$work/ssh_key.pub")"
PK_CONTROLLER_URL=http://10.0.2.2:$port
PK_ENROLLMENT_TOKEN=$enroll
PK_TIMEZONE=Europe/Berlin
PK_KEYBOARD=dk
PK_SSH=lan
PK_AGENT_TARBALL=$tarball
ENV
if $no_ssh; then
  sed -i -e '/^PK_ADMIN_SSH_PUBKEY=/d' -e 's/^PK_SSH=.*/PK_SSH=off/' "$work/test.env"
fi
# Without --wifi, no Wi-Fi settings at all: the installer and the tablet use the cable only.
if $wifi; then
  printf '%s\n' PK_WIFI_SSID=no-wifi-in-the-vm PK_WIFI_PSK=not-a-real-password PK_WIFI_COUNTRY=DK >>"$work/test.env"
fi
"$here/build.sh" --insecure --iso "$iso" --env "$work/test.env" --out "$work" >/dev/null
if $wifi; then
  say "adding a simulated Wi-Fi network to the image"
  xorriso -osirrox on -indev "$work/panelkeeper-installer.iso" -extract /autoinstall.yaml "$work/autoinstall.yaml" 2>/dev/null
  chmod u+w "$work/autoinstall.yaml"
  python3 - "$work/autoinstall.yaml" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1]))
doc["autoinstall"]["early-commands"].insert(0, "sh /cdrom/test-wifi-ap.sh")
open(sys.argv[1], "w").write("#cloud-config\n" + yaml.safe_dump(doc, sort_keys=False))
PY
  xorriso -indev "$work/panelkeeper-installer.iso" -outdev "$work/wifi.iso" \
    -map "$work/autoinstall.yaml" /autoinstall.yaml -map "$here/test/test-wifi-ap.sh" /test-wifi-ap.sh \
    -boot_image any replay 2>"$work/xorriso.log" || die "couldn't add the Wi-Fi test to the image"
  mv "$work/wifi.iso" "$work/panelkeeper-installer.iso"
fi
qemu-img create -q -f qcow2 "$work/disk.qcow2" 20G
cp "$ovmf_vars" "$work/OVMF_VARS.fd"
else
  cp "$saved"/ssh_key "$saved"/ssh_key.pub "$saved"/OVMF_VARS.fd "$work"/
  qemu-img create -q -f qcow2 -F qcow2 -b "$saved/disk.qcow2" "$work/disk.qcow2"
fi

# exec: started with &, the pid must be qemu's own, not a subshell's, or cleanup's kill misses it
# and its wait hangs with the VM still running.
qemu() {
  exec qemu-system-x86_64 -enable-kvm -machine q35 -cpu host -smp 4 -m 4096 \
    -drive if=pflash,format=raw,readonly=on,file="$ovmf_code" \
    -drive if=pflash,format=raw,file="$work/OVMF_VARS.fd" \
    -drive if=virtio,format=qcow2,file="$work/disk.qcow2" \
    -netdev user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22 -device virtio-net-pci,netdev=net0 \
    -device virtio-vga -display none -device virtio-multitouch-pci \
    -qmp unix:"$work/qmp.sock",server=on,wait=off \
    "$@"
}
# qmp screenshot FILE | qmp quit (like a power cut) |
# qmp hold SECONDS (holds left Shift: harmless if it lands anywhere else) |
# qmp keys CHORD... (presses each, e.g. f12 ctrl-shift-i)
qmp() {
  python3 - "$work/qmp.sock" "$@" <<'PY'
import json, socket, sys, time
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); f = s.makefile("rw")
def cmd(c, **a):
    f.write(json.dumps({"execute": c, "arguments": a} if a else {"execute": c}) + "\n"); f.flush()
    while True:
        r = json.loads(f.readline())
        if "error" in r: raise SystemExit(r["error"]["desc"])
        if "return" in r: return r
def key(down):
    cmd("input-send-event", events=[{"type": "key", "data": {"down": down, "key": {"type": "qcode", "data": "shift"}}}])
f.readline(); cmd("qmp_capabilities")
if sys.argv[2] == "screenshot":
    cmd("screendump", filename=sys.argv[3], format="png")
elif sys.argv[2] == "quit":
    cmd("quit")
elif sys.argv[2] == "keys":
    for chord in sys.argv[3:]:
        cmd("send-key", keys=[{"type": "qcode", "data": k} for k in chord.split("-")])
        time.sleep(0.5)
else:
    key(True); time.sleep(float(sys.argv[3])); key(False)
PY
}
screenshot() { qmp screenshot "$1"; }
vm_ssh() {
  ssh -i "$work/ssh_key" -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR -o ConnectTimeout=5 pkadmin@127.0.0.1 "$@"
}

if ! $use_saved; then
say "installing (unattended; the VM powers off when done)"
# As a USB stick, not a CD: that's how tablets boot it, through a different part of the image.
qemu -drive if=none,id=stick,format=raw,snapshot=on,file="$work/panelkeeper-installer.iso" \
  -device qemu-xhci -device usb-storage,drive=stick,removable=on,bootindex=0 -serial file:"$work/install-serial.log" &
vm=$!
pids+=("$vm")
# The installer asks before it erases anything (confirm-wipe.py) and says so on the serial port.
log=$work/install-serial.log
until grep -q 'panelkeeper-confirm: waiting' "$log" 2>/dev/null; do
  kill -0 $vm 2>/dev/null || die "the VM stopped before the installer asked for confirmation"
  [ $SECONDS -gt $deadline_s ] && { screenshot "$work/install-timeout.png" || true; die "no confirmation prompt within 20 minutes"; }
  sleep 2
done
sleep 3
if $cancel; then
  screenshot "$work/confirm.png" && say "asked to confirm (screen: out/vm/confirm.png); not answering"
  while kill -0 $vm 2>/dev/null; do
    [ $SECONDS -gt $deadline_s ] && { screenshot "$work/cancel-timeout.png" || true; die "the VM didn't power off by itself (screen: out/vm/cancel-timeout.png)"; }
    sleep 5
  done
  grep -q 'panelkeeper-confirm: not confirmed' "$log" || die "the VM stopped, but not because nobody confirmed"
  written=$(qemu-img map --output=json "$work/disk.qcow2" | python3 -c 'import json,sys; print(sum(e["length"] for e in json.load(sys.stdin) if e.get("data")))')
  [ "$written" = 0 ] || die "$written bytes were written to the disk"
  say "PASS: not confirmed, powered off by itself, nothing written to the disk ($((SECONDS / 60)) min)"
  exit 0
fi
screenshot "$work/confirm.png" && say "asked to confirm (screen: out/vm/confirm.png); holding a key for 4 s"
qmp hold 4
for _ in $(seq 15); do grep -q 'panelkeeper-confirm: confirmed' "$log" && break; sleep 1; done
grep -q 'panelkeeper-confirm: confirmed' "$log" || { screenshot "$work/confirm-failed.png" || true; die "holding a key didn't confirm (screen: out/vm/confirm-failed.png)"; }
say "confirmed; installing"
while kill -0 $vm 2>/dev/null; do
  if [ $SECONDS -gt $deadline_s ]; then
    screenshot "$work/install-timeout.png" || true
    die "install still running after 20 minutes (screen: out/vm/install-timeout.png)"
  fi
  sleep 10
done
say "install finished; booting the installed system"
# Keep it as installed for --saved; this run goes on in a copy-on-write layer over it.
# (Without SSH, --saved couldn't enroll it anew.)
if ! $no_ssh; then
  fresh "$saved"
  mv "$work/disk.qcow2" "$saved/"
  cp "$work"/ssh_key "$work"/ssh_key.pub "$work"/OVMF_VARS.fd "$saved"/
  qemu-img create -q -f qcow2 -F qcow2 -b "$saved/disk.qcow2" "$work/disk.qcow2"
fi
fi

qemu -serial file:"$work/boot-serial.log" &
pids+=($!)
if $use_saved; then
  # It still has the last run's enrollment token, which this controller doesn't know.
  say "enrolling the saved system with this controller"
  for _ in $(seq 60); do vm_ssh true 2>/dev/null && break; sleep 2; done
  python3 -c 'import json,sys; print(json.dumps({"controllerUrl": sys.argv[1], "enrollmentToken": sys.argv[2], "name": "Test VM"}))' \
    "http://10.0.2.2:$port" "$enroll" |
    vm_ssh 'sudo systemctl stop panelkeeper-agent && sudo rm -f /etc/panelkeeper/device.json &&
      sudo install -o panelkeeper -g panelkeeper -m 600 /dev/stdin /etc/panelkeeper/bootstrap.json &&
      sudo systemctl start panelkeeper-agent' || die "couldn't enroll the saved system"
fi
online=''
while [ $SECONDS -lt $deadline_s ]; do
  online=$(api "http://127.0.0.1:$port/api/v1/devices" | python3 -c '
import json, sys
for d in json.load(sys.stdin)["devices"]:
    if d["name"] == "Test VM" and d["online"]: print(d["id"])' || true)
  [ -n "$online" ] && break
  sleep 5
done
[ -n "$online" ] || { screenshot "$work/boot-timeout.png" || true; die "device not online within 20 minutes (screen: out/vm/boot-timeout.png)"; }
say "device online: $online"

# Wait (up to 2 minutes) until the kiosk reports the configured page loaded.
kiosk_ok() {
  api "http://127.0.0.1:$port/api/v1/devices/$online" >"$work/device.json" &&
    python3 - "$work/device.json" <<'PY'
import json, sys
k = (json.load(open(sys.argv[1])).get("state") or {}).get("kiosk") or {}
ok = k.get("loaded") and not k.get("lastError") and str(k.get("url", "")).endswith("/welcome")
raise SystemExit(0 if ok else 1)
PY
}
for _ in $(seq 24); do kiosk_ok && break; sleep 5; done
python3 - "$work/device.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
s = d.get("state") or {}
print("  platform:", d.get("platform"), "agent", d.get("agentVersion"))
print("  capabilities:", ", ".join(d.get("capabilities") or []))
print("  kiosk:", json.dumps(s.get("kiosk")))
print("  config applied:", d.get("appliedConfigVersion"), "of", d.get("configVersion"))
PY
kiosk_ok || { screenshot "$work/screen.png" || true; die "kiosk not on the configured page (screen: out/vm/screen.png)"; }
# What Chrome shows, captured through the agent (DevTools), independent of the VM's display.
api "http://127.0.0.1:$port/api/v1/devices/$online/screen.jpg" -o "$work/page.jpg" && say "page as Chrome renders it: out/vm/page.jpg"
if $no_ssh; then
  # QEMU takes the connection for the VM and closes it when nothing listens there, so ask for
  # SSH's greeting. (The other runs show that this port leads to the VM's SSH.)
  greeting=$(timeout 10 bash -c 'exec 3<>/dev/tcp/127.0.0.1/2222 && head -c 4 <&3' 2>/dev/null || true)
  [ -z "$greeting" ] || die "PK_SSH=off, but SSH answers: $greeting"
  say "no SSH"
  say "PASS: installed without an SSH key and online in $((SECONDS / 60)) min $((SECONDS % 60)) s"
  exit 0
fi
# PK_SSH=lan (04-agent-linux.md Decision 36): this script logs in from 10.0.2.2, a private
# address, but sshd must refuse a public one. --saved has whatever the last full run installed.
if ! $use_saved; then
  # Not piped into grep -q: that stops reading at the match, and with pipefail ssh's complaint counts.
  sshd_denies() {
    local settings
    settings=$(vm_ssh "sudo sshd -T -C user=pkadmin,host=test,addr=$1") || die "couldn't ask sshd for its settings"
    grep -qx 'denyusers \*' <<<"$settings"
  }
  sshd_denies 203.0.113.5 || die "PK_SSH=lan, but sshd takes logins from a public address"
  sshd_denies 192.168.1.20 && die "PK_SSH=lan, but sshd refuses logins from the LAN"
  say "SSH only from private addresses"
fi
# No user may read every input device (04-agent-linux.md Decision 35): the agent reads the
# touchscreen through a udev rule, and sway gets it from logind.
groups=$(vm_ssh 'id -nG kiosk; id -nG panelkeeper' | tr '\n' ' ')
[[ " $groups " == *" input "* ]] && die "a user is in the input group: $groups"
touch_log=$(vm_ssh 'sudo journalctl -b -o cat -u panelkeeper-agent | grep -i "touch"' || true)
grep -Eq '^touchscreen: .*\(event[0-9]+\)$' <<<"$touch_log" || die "the agent didn't open the touchscreen: $touch_log"
grep -Eq '^touchscreen [^(]*: |touch reader stopped' <<<"$touch_log" && die "the agent's touch reader failed: $touch_log"
sway_touch=$(vm_ssh 'sudo -u kiosk sh -c "SWAYSOCK=\$(ls /run/user/\$(id -u)/sway-ipc.*.sock | head -n1) swaymsg -r -t get_inputs"' |
  python3 -c 'import json,sys; print(sum(1 for d in json.load(sys.stdin) if d.get("type") == "touch"))') ||
  die "couldn't ask sway for its inputs"
[ "$sway_touch" -ge 1 ] || die "sway has no touchscreen"
say "no user in the input group; the agent and sway both have the touchscreen"
# Chrome's policy blocks file:// (04-agent-linux.md Decision 34), and Chrome itself refuses DevTools
# in the kiosk. The agent's connection on 127.0.0.1:9222 must still work: kiosk_ok and page.jpg
# went through it, and so does this, which tries a file:// page and goes back.
blocked=$(vm_ssh '/opt/panelkeeper/current/node --input-type=module -' <<'JS'
const page = (await (await fetch('http://127.0.0.1:9222/json/list')).json()).find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let id = 0;
const send = (method, params) => new Promise((resolve) => {
  const mine = ++id;
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id === mine) resolve(m); });
  ws.send(JSON.stringify({ id: mine, method, params }));
});
const tried = await send('Page.navigate', { url: 'file:///etc/hostname' });
await send('Page.navigate', { url: page.url });
console.log(tried.result?.errorText ?? JSON.stringify(tried));
ws.close();
JS
) || die "couldn't reach Chrome's DevTools port in the VM"
[[ $blocked == *ERR_BLOCKED_BY_ADMINISTRATOR* ]] || die "Chrome opened a file:// page: $blocked"
say "Chrome's policy blocks file:// pages"
# A DevTools window would be a devtools:// target. OK closes Chrome's "not allowed" notice.
qmp keys f12 ctrl-shift-i ctrl-shift-j
sleep 5
targets=$(vm_ssh 'curl -fsS -m 5 http://127.0.0.1:9222/json/list') || die "couldn't list Chrome's pages in the VM"
[[ $targets == *'"devtools://'* ]] && die "a key opened DevTools in the kiosk"
qmp keys ret
say "F12, Ctrl+Shift+I and Ctrl+Shift+J don't open DevTools"
for _ in $(seq 24); do kiosk_ok && break; sleep 5; done
kiosk_ok || die "kiosk not back on its page after the file:// test"
# The VM's display redraws slowly (software rendering), so give it time before the screenshot.
sleep 30
screenshot "$work/screen.png" && say "VM display: out/vm/screen.png"

# Rotation: the kiosk must come back turned, not crash (cage did: 04-agent-linux.md Decision 26).
kiosk_restarts() { vm_ssh 'systemctl show -P NRestarts panelkeeper-kiosk'; }
restarts=$(kiosk_restarts)
api -X PATCH -d '{"linux":{"rotation":"90"}}' "http://127.0.0.1:$port/api/v1/devices/$online/config" >/dev/null
sleep 10
for _ in $(seq 24); do kiosk_ok && break; sleep 5; done
kiosk_ok || { screenshot "$work/rotated.png" || true; die "kiosk not back after rotating (screen: out/vm/rotated.png)"; }
sleep 20
[ "$(kiosk_restarts)" = "$restarts" ] || die "the kiosk keeps restarting when rotated"
api "http://127.0.0.1:$port/api/v1/devices/$online/screen.jpg" -o "$work/page-rotated.jpg"
python3 - "$work/page-rotated.jpg" <<'PY' || die "rotated 90, but the page isn't portrait (out/vm/page-rotated.jpg)"
import struct, sys
data = open(sys.argv[1], "rb").read()
i = 2
while data[i] == 0xFF and data[i + 1] not in (0xC0, 0xC1, 0xC2):
    i += 2 + struct.unpack(">H", data[i + 2 : i + 4])[0]
h, w = struct.unpack(">HH", data[i + 5 : i + 9])
print(f"  rotated page: {w}x{h}")
raise SystemExit(0 if h > w else 1)
PY
screenshot "$work/screen-rotated.png" && say "rotated 90: out/vm/screen-rotated.png"
api -X PATCH -d '{"linux":{"rotation":"normal"}}' "http://127.0.0.1:$port/api/v1/devices/$online/config" >/dev/null
for _ in $(seq 24); do sleep 5; kiosk_ok && break; done
if $wifi; then
  say "restarting the installed system with only Wi-Fi"
  vm_ssh 'sudo tee /usr/local/sbin/test-wifi-ap.sh >/dev/null' <"$here/test/test-wifi-ap.sh"
  vm_ssh 'sudo tee /etc/systemd/system/test-wifi-ap.service >/dev/null' <<'UNIT'
[Unit]
DefaultDependencies=no
After=local-fs.target systemd-udevd.service systemd-modules-load.service
Wants=network-pre.target
Before=network-pre.target systemd-networkd.service
[Service]
Type=oneshot
RemainAfterExit=yes
KillMode=process
ExecStart=/bin/sh /usr/local/sbin/test-wifi-ap.sh
[Install]
WantedBy=multi-user.target
UNIT
  vm_ssh 'sudo systemctl enable -q test-wifi-ap.service && sudo systemd-run -q --on-active=2 systemctl reboot'
  is_online() {
    api "http://127.0.0.1:$port/api/v1/devices/$online" |
      python3 -c 'import json,sys; raise SystemExit(0 if json.load(sys.stdin)["online"] else 1)'
  }
  for _ in $(seq 60); do is_online || break; sleep 1; done
  for _ in $(seq 60); do is_online && break; sleep 3; done
  sleep 12
  is_online || { screenshot "$work/screen.png" || true; die "not online over Wi-Fi after a restart (screen: out/vm/screen.png)"; }
  route=$(grep -a 'test-wifi:' "$work/boot-serial.log" | tail -n1)
  [[ $route == *"dev wlan0"* ]] || die "online after a restart, but not over Wi-Fi: $route"
  say "online over Wi-Fi after a restart"
fi
if $update; then
  # shellcheck source=test/vm-update.sh
  . "$here/test/vm-update.sh"
  test_updates
fi
say "PASS: installed and online in $((SECONDS / 60)) min $((SECONDS % 60)) s"
if $keep; then
  echo "VM and controller keep running (ssh -i $work/ssh_key -p 2222 pkadmin@127.0.0.1). Ctrl+C to stop."
  wait
fi
