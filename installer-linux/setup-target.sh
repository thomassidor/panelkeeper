#!/bin/sh
# Runs inside the freshly installed system (`curtin in-target`) at the end of autoinstall.
# The installer copied the payload (this script, agent.tar.gz, bootstrap.json, admin-user) to
# /opt/panelkeeper/install. The system files come from the agent tarball's rootfs/, as they do in
# an update, including /opt/panelkeeper/update-key.pem.
set -eu
P=/opt/panelkeeper/install
# The payload holds the setup code: remove it however this ends. bootstrap.json is copied to
# /etc/panelkeeper (mode 600) below, where the agent reads it.
trap 'rm -rf "$P"' EXIT
trap 'exit 1' HUP INT TERM
log() { echo "panelkeeper: $*"; }

log "creating users"
# Neither is in the input group, which reads every keystroke: sway gets its devices through
# logind, and the agent reads touchscreens only, by a udev rule (90-panelkeeper.rules).
id panelkeeper >/dev/null 2>&1 ||
  useradd --system --home-dir /var/lib/panelkeeper --no-create-home --shell /usr/sbin/nologin \
    --groups video,render panelkeeper
id kiosk >/dev/null 2>&1 ||
  useradd --system --create-home --home-dir /var/lib/panelkeeper-kiosk --shell /usr/sbin/nologin \
    --groups video,render kiosk

# The admin logs in with an SSH key only and has no usable password, so sudo can't ask for one.
admin=$(cat "$P/admin-user")
echo "$admin ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-panelkeeper-admin
chmod 440 /etc/sudoers.d/90-panelkeeper-admin
visudo -cf /etc/sudoers.d/90-panelkeeper-admin

# PK_SSH (Decision 36). A payload from before it has no ssh file: SSH stays on.
ssh=on
[ ! -f "$P/ssh" ] || ssh=$(cat "$P/ssh")
log "SSH: $ssh"
case $ssh in
  on) ;;
  lan) install -m 644 "$P/sshd-lan.conf" /etc/ssh/sshd_config.d/10-panelkeeper-lan.conf ;;
  off) systemctl disable ssh.service ssh.socket 2>/dev/null || true; systemctl mask ssh.service ssh.socket ;;
  *) echo "panelkeeper: unknown SSH mode '$ssh'" >&2; exit 1 ;;
esac

log "installing Google Chrome"
install -d -m 755 /etc/apt/keyrings
curl -fsSL https://dl.google.com/linux/linux_signing_key.pub -o /etc/apt/keyrings/google-chrome.asc
# Same file name Chrome's own package maintains, so the repo is never listed twice.
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main" \
  > /etc/apt/sources.list.d/google-chrome.list
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends google-chrome-stable fonts-noto-color-emoji

log "installing the agent"
version=$(tar -xzOf "$P/agent.tar.gz" VERSION)
release=/opt/panelkeeper/releases/$version
mkdir -p "$release"
tar -xzf "$P/agent.tar.gz" -C "$release" --no-same-owner
# As the updater does (update.py): a tarball built on Windows carries no modes, so scripts are made
# executable and nothing else is.
find "$release" -type d -exec chmod 755 {} +
find "$release" -type f -exec sh -c \
  'for f; do if [ "$(head -c 2 "$f" | tr -d "\0")" = "#!" ]; then chmod 755 "$f"; else chmod 644 "$f"; fi; done' \
  sh {} +
chmod 755 "$release/node"
ln -sfn "$release" /opt/panelkeeper/current

log "installing system files"
cp -R "$release/rootfs/." /
chmod 755 /opt/panelkeeper/bin/* /opt/panelkeeper/lib/*
install -d -o panelkeeper -g panelkeeper -m 700 /etc/panelkeeper
install -o panelkeeper -g panelkeeper -m 600 "$P/bootstrap.json" /etc/panelkeeper/bootstrap.json
install -d -o panelkeeper -g panelkeeper -m 755 /var/lib/panelkeeper

log "disabling sleep, enabling services"
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
systemctl enable panelkeeper-agent.service panelkeeper-kiosk.service \
  panelkeeper-power.service panelkeeper-update.path panelkeeper-update-recover.service

log "done (agent $version)"
