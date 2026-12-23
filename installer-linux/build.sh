#!/usr/bin/env bash
# Builds the Panelkeeper USB installer. Run it in Linux or WSL; see README.md.
#
#   ./build.sh --iso ubuntu-24.04.5-live-server-amd64.iso    method A (default):
#        out/panelkeeper-installer.iso, a stock ISO with the config added and
#        GRUB set to install automatically. Flash it with balenaEtcher or Rufus.
#   ./build.sh --cidata                                       method B (fallback):
#        out/cidata/, the files for a FAT partition labelled CIDATA next to a stock ISO.
#
#   --env FILE   settings file (default: .env next to this script)
#   --out DIR    where to write (default: out/ next to this script)
#   --insecure   accept an http:// controller address (a test controller on the LAN only: the
#                tablet then sends its setup code and credentials unencrypted)
#
# Needs: python3, openssl, xorriso (method A). Never prints secrets.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
env_file=$here/.env
out=$here/out
iso=''
mode=''
insecure=false
while [ $# -gt 0 ]; do
  case $1 in
    --iso) iso=${2:?--iso needs a file}; mode=iso; shift 2 ;;
    --cidata) mode=cidata; shift ;;
    --env) env_file=${2:?--env needs a file}; shift 2 ;;
    --out) out=${2:?--out needs a directory}; shift 2 ;;
    --insecure) insecure=true; shift ;;
    -h | --help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$mode" ] || { echo "usage: $0 --iso <ubuntu-server.iso> | --cidata  [--env FILE]" >&2; exit 2; }
die() { echo "build.sh: $*" >&2; exit 1; }
for tool in python3 openssl; do command -v $tool >/dev/null || die "needs $tool"; done
[ "$mode" = cidata ] || command -v xorriso >/dev/null || die "needs xorriso (sudo apt install xorriso)"
[ -f "$env_file" ] || die "no $env_file; copy .env.example and fill it in"

# Parse KEY=VALUE lines without running them as shell, so `$` or backticks in a password stay
# literal. Quoted values are taken verbatim, up to the first closing quote with a " #" comment after
# it, else the last one in the line; unquoted ones end at " #".
shopt -s extglob
declare -A cfg
while IFS= read -r line || [ -n "$line" ]; do
  line=${line%$'\r'}
  [[ $line =~ ^[[:space:]]*(#|$) ]] && continue
  [[ $line =~ ^[[:space:]]*([A-Z0-9_]+)=(.*)$ ]] || die "can't parse a line in $(basename "$env_file") (not KEY=VALUE)"
  key=${BASH_REMATCH[1]}
  val=${BASH_REMATCH[2]}
  if [[ $val =~ ^([\"\'])(.*) ]]; then
    # The comment goes first: it may end in a quote of its own.
    q=${BASH_REMATCH[1]} rest=${BASH_REMATCH[2]}
    before=${rest%%"$q"+([[:space:]])#*}
    [ "$before" = "$rest" ] || val=$q$before$q
  fi
  if [[ $val =~ ^\"(.*)\"[[:space:]]*(#.*)?$ ]] || [[ $val =~ ^\'(.*)\'[[:space:]]*(#.*)?$ ]]; then
    val=${BASH_REMATCH[1]}
  else
    val=${val%%[[:space:]]#*}
    val=${val%"${val##*[![:space:]]}"}
  fi
  cfg[$key]=$val
done < "$env_file"

cfg[PK_AGENT_TARBALL]=${cfg[PK_AGENT_TARBALL]:-../agent-linux/dist/panelkeeper-agent-linux-x64.tar.gz}
cfg[PK_SSH]=${cfg[PK_SSH]:-on}
required=(PK_HOSTNAME PK_ADMIN_USER PK_CONTROLLER_URL PK_ENROLLMENT_TOKEN PK_DEVICE_NAME PK_TIMEZONE PK_KEYBOARD)
# With SSH off there is nobody to log in, so no key is needed.
[ "${cfg[PK_SSH]}" = off ] && [ -z "${cfg[PK_ADMIN_SSH_PUBKEY]:-}" ] || required+=(PK_ADMIN_SSH_PUBKEY)
# Wi-Fi is all three or none: without it, the tablet uses a network cable only.
wifi_keys=(PK_WIFI_SSID PK_WIFI_PSK PK_WIFI_COUNTRY)
wifi=false
for k in "${wifi_keys[@]}"; do [ -z "${cfg[$k]:-}" ] || wifi=true; done
! $wifi || required+=("${wifi_keys[@]}")
missing=()
for k in "${required[@]}"; do [ -n "${cfg[$k]:-}" ] || missing+=("$k"); done
[ ${#missing[@]} -eq 0 ] || die "missing in $(basename "$env_file"): ${missing[*]}"

[[ ${cfg[PK_HOSTNAME]} =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die "PK_HOSTNAME must be a plain host name (a-z, 0-9, -)"
[[ ${cfg[PK_ADMIN_USER]} =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "PK_ADMIN_USER is not a valid user name"
# Names the installer refuses (system users and groups), and the two this installer creates.
case ${cfg[PK_ADMIN_USER]} in
  root | admin | daemon | bin | sys | sync | games | man | lp | mail | news | uucp | proxy | www-data |     backup | list | irc | nobody | sudo | adm | users | ubuntu | panelkeeper | kiosk | systemd-*)
    die "PK_ADMIN_USER '${cfg[PK_ADMIN_USER]}' is reserved; pick another name" ;;
esac
[ -z "${cfg[PK_ADMIN_SSH_PUBKEY]:-}" ] || [[ ${cfg[PK_ADMIN_SSH_PUBKEY]} =~ ^(ssh-|ecdsa-|sk-)[^[:space:]]+[[:space:]]+[A-Za-z0-9+/]+=*([[:space:]].*)?$ ]] ||
  die "PK_ADMIN_SSH_PUBKEY isn't a public key; it is the whole line of a file such as ~/.ssh/id_ed25519.pub"
[[ ${cfg[PK_SSH]} =~ ^(on|lan|off)$ ]] || die "PK_SSH must be on, lan or off"
[[ ${cfg[PK_CONTROLLER_URL]} =~ ^https?://[^/]+/?$ ]] || die "PK_CONTROLLER_URL must be like https://panelkeeper.example.com"
[[ ${cfg[PK_CONTROLLER_URL]} == https://* ]] || $insecure ||
  die "PK_CONTROLLER_URL is http://, so the tablet would send its setup code and credentials unencrypted; use https://, or pass --insecure for a test controller"
[[ ${cfg[PK_ENROLLMENT_TOKEN]} =~ ^pk_enr_[A-Za-z0-9_-]+$ ]] || die "PK_ENROLLMENT_TOKEN must be a setup code, pk_enr_ and then letters and digits: Panels -> Add a panel makes one"
! $wifi || [[ ${cfg[PK_WIFI_COUNTRY]} =~ ^[A-Z]{2}$ ]] || die "PK_WIFI_COUNTRY must be a two-letter country code"
# An IANA name, and one this machine knows if it has the time zone database.
tz=${cfg[PK_TIMEZONE]}
[[ $tz =~ ^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$ ]] && { [ ! -d /usr/share/zoneinfo ] || [ -f "/usr/share/zoneinfo/$tz" ]; } ||
  die "PK_TIMEZONE '$tz' is not a time zone; use a name like Europe/Copenhagen or Etc/UTC"
# A layout only (no variant), as autoinstall's keyboard.layout takes it: us, dk, gb, latam …
[[ ${cfg[PK_KEYBOARD]} =~ ^[a-z]{2,8}$ ]] || die "PK_KEYBOARD '${cfg[PK_KEYBOARD]}' is not a keyboard layout; use one like us, gb, de or dk"
psk=${cfg[PK_WIFI_PSK]:-}
psk_len=${#psk}
! $wifi || { [ "$psk_len" -ge 8 ] && [ "$psk_len" -le 63 ]; } || die "PK_WIFI_PSK must be 8–63 characters (WPA2 passphrase)"
tarball=${cfg[PK_AGENT_TARBALL]}
[[ $tarball = /* ]] || tarball=$here/$tarball
[ -f "$tarball" ] || die "no agent tarball at $tarball; run: pnpm --filter @panelkeeper/agent-linux build --fetch-node"
# The system files, and the key the tablet will check updates against, come from the tarball: the
# installer and every update then carry the same ones.
tar -tzf "$tarball" rootfs/opt/panelkeeper/update-key.pem >/dev/null 2>&1 ||
  die "$tarball has no update key; rebuild it after: pnpm signing-key"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
payload=$work/panelkeeper
mkdir -p "$payload" "$out"

# A random admin password nobody sees: only its hash is written.
admin_hash=$(head -c 32 /dev/urandom | base64 | openssl passwd -6 -stdin)

# Render with Python so every value is quoted as YAML, whatever it contains (render.py).
export PK_RENDER_ADMIN_HASH=$admin_hash
for k in "${required[@]}"; do export "PKR_$k=${cfg[$k]}"; done
python3 "$here/render.py" "$here/autoinstall.yaml.tmpl" "$work/user-data" "$payload/bootstrap.json"
for k in "${required[@]}"; do unset "PKR_$k"; done
unset PK_RENDER_ADMIN_HASH
printf '%s\n' "${cfg[PK_ADMIN_USER]}" > "$payload/admin-user"
printf '%s\n' "${cfg[PK_SSH]}" > "$payload/ssh"
cp "$here/sshd-lan.conf" "$payload/"
cp "$here/setup-target.sh" "$payload/"
cp "$here/confirm-wipe.py" "$here/network-up.py" "$payload/"
cp "$tarball" "$payload/agent.tar.gz"
printf 'instance-id: panelkeeper-%s\n' "${cfg[PK_HOSTNAME]}" > "$work/meta-data"

if [ "$mode" = cidata ]; then
  rm -rf "$out/cidata"
  mkdir -p "$out/cidata"
  cp -R "$work/user-data" "$work/meta-data" "$payload" "$out/cidata/"
  chmod -R go-rwx "$out/cidata"
  echo "wrote $out/cidata/: copy its contents to a FAT partition labelled CIDATA (see README.md)"
  exit 0
fi

[ -f "$iso" ] || die "no ISO at $iso"
xorriso -osirrox on -indev "$iso" -extract /boot/grub/grub.cfg "$work/grub.cfg" -extract /md5sum.txt "$work/md5sum.txt" 2>/dev/null ||
  die "$iso doesn't look like an Ubuntu Server ISO (no /boot/grub/grub.cfg)"
chmod u+w "$work/grub.cfg" "$work/md5sum.txt"
# First menu entry: install without asking, after a short pause. Leave the others as they are.
python3 - "$work/grub.cfg" <<'PY'
import re, sys
path = sys.argv[1]
cfg = open(path).read()
cfg = re.sub(r"^set timeout=.*$", "set timeout=5", cfg, count=1, flags=re.M)
cfg, n = re.subn(r'^menuentry "[^"]*"', 'menuentry "Install Panelkeeper (asks, then ERASES THE INTERNAL DISK)"', cfg, count=1, flags=re.M)
cfg, m = re.subn(r"^(\s*linux\s+/casper/vmlinuz)(\s)", r"\1 autoinstall\2", cfg, count=1, flags=re.M)
if not (n and m):
    raise SystemExit("unexpected grub.cfg layout; use --cidata instead")
open(path, "w").write(cfg)
PY
grub_md5=$(md5sum "$work/grub.cfg" | cut -d' ' -f1)
sed -i "s|^[0-9a-f]\{32\}  \./boot/grub/grub.cfg\$|$grub_md5  ./boot/grub/grub.cfg|" "$work/md5sum.txt"
cp "$work/user-data" "$work/autoinstall.yaml"
# Leave out the NVIDIA drivers (about 770 MB): tablets don't need them, and without them the image
# fits a 4 GB stick. Nothing that gets installed depends on them.
sed -i '\|  \./pool/restricted/.*nvidia|d' "$work/md5sum.txt"

target=$out/panelkeeper-installer.iso
rm -f "$target"
xorriso -indev "$iso" -outdev "$target" \
  -find /pool -type f -wholename '/pool/restricted/*nvidia*' -exec rm -- \
  -map "$work/autoinstall.yaml" /autoinstall.yaml \
  -map "$payload" /panelkeeper \
  -map "$work/grub.cfg" /boot/grub/grub.cfg \
  -map "$work/md5sum.txt" /md5sum.txt \
  -boot_image any replay 2>"$work/xorriso.log" || { tail -20 "$work/xorriso.log" >&2; die "xorriso failed"; }
chmod 600 "$target"
# "4 GB" sticks hold 3.8 GB or a little more.
[ "$(stat -c %s "$target")" -le 3800000000 ] || echo "build.sh: warning: the image is too big for a 4 GB stick" >&2
secrets="the enrollment token"
! $wifi || secrets="the Wi-Fi key and $secrets"
echo "wrote $target ($(du -h "$target" | cut -f1)). It contains $secrets: keep it private."
