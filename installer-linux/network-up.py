#!/usr/bin/env python3
"""Gets the live installer online before anything else happens.

Runs as part of the first early-command of the autoinstall. Subiquity (the Ubuntu installer) only
starts installing wpa_supplicant when it sees a Wi-Fi card, connects without waiting for it, and
decides within 10 seconds whether it's online. Over Wi-Fi it therefore always ends up offline and
fails on the first package that isn't on the stick, after it has erased the disk. So this script:

1. installs wpa_supplicant from the packages on the stick;
2. gives the Wi-Fi interface its real name in /autoinstall.yaml (netplan needs it by name), or
   drops Wi-Fi if there is no card (without Wi-Fi in the settings, it uses the cable only);
3. wraps `netplan apply`, which Subiquity runs again later, so that it returns only once there is
   a default route;
4. applies the network config and checks that the Ubuntu package server answers.

If that fails, it writes the reason to /run/pk-network-problem and exits 1. confirm-wipe.py then
shows the reason instead of offering to erase the disk.
"""

import glob
import os
import socket
import subprocess
import sys
import time

import yaml

AUTOINSTALL = "/autoinstall.yaml"
PROBLEM = "/run/pk-network-problem"
NETPLAN = "/usr/sbin/netplan"
NETPLAN_FILE = "/etc/netplan/60-panelkeeper.yaml"
PACKAGE_SERVER = ("archive.ubuntu.com", 80)
ONLINE_TIMEOUT_S = 90

WRAPPER = """#!/bin/sh
# Installed by Panelkeeper's network-up.py, in the live installer only.
{real} "$@"
rc=$?
if [ "$1" = apply ]; then
  for _ in $(seq 60); do
    [ -n "$(ip -4 route show default)$(ip -6 route show default)" ] && sleep 2 && break
    sleep 1
  done
fi
exit $rc
"""


def log(line):
    print(f"panelkeeper-network: {line}", flush=True)


def run(*cmd):
    """Runs a command; if it fails, raises an error with the end of what it printed."""
    # Early-commands inherit the environment of Subiquity's snap. With SNAP set, netplan asks for
    # help over D-Bus instead of doing the work, and times out. So: a clean environment.
    env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8", "DEBIAN_FRONTEND": "noninteractive"}
    r = subprocess.run(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False)
    for line in r.stdout.splitlines():
        log(line)
    if r.returncode:
        end = "\n  ".join(r.stdout.strip().splitlines()[-6:])
        raise RuntimeError(f"{' '.join(cmd[:2])} failed ({r.returncode}):\n  {end}")


def report(reason):
    log(f"offline: {reason}")
    with open(PROBLEM, "w") as f:
        f.write(reason)


def wifi_cards(sys_net="/sys/class/net"):
    return sorted(os.path.basename(os.path.dirname(p)) for p in glob.glob(f"{sys_net}/*/wireless"))


def use_wifi_card(doc, cards):
    """Renames the "wlan0" placeholder to the first real card, or drops Wi-Fi without one."""
    net = doc.get("autoinstall", doc)["network"]
    if "wifis" not in net:
        return net  # no Wi-Fi in the settings: a network cable only
    if cards:
        net["wifis"] = {cards[0]: net["wifis"].pop("wlan0")}
    else:
        net.pop("wifis", None)
    return net


def install_wpa_supplicant(pool="/cdrom/pool/main"):
    if os.path.exists("/usr/sbin/wpa_supplicant"):
        return
    debs = glob.glob(f"{pool}/w/wpa/wpasupplicant_*.deb")
    debs += glob.glob(f"{pool}/p/pcsc-lite/libpcsclite1_*.deb")
    run("dpkg", "-i", *debs)


def unblock_radios():
    for path in glob.glob("/sys/class/rfkill/rfkill*/soft"):
        try:
            with open(path, "w") as f:
                f.write("0")
        except OSError:
            pass


def wrap_netplan():
    real = os.path.realpath(NETPLAN)
    if real == NETPLAN:
        return  # already wrapped
    os.unlink(NETPLAN)
    with open(NETPLAN, "w") as f:
        f.write(WRAPPER.format(real=real))
    os.chmod(NETPLAN, 0o755)


def online():
    try:
        socket.create_connection(PACKAGE_SERVER, timeout=5).close()
        return True
    except OSError:
        return False


def explain(cards, ssid, wifi_log, has_route):
    """A short reason for a person, from what wpa_supplicant logged. `ssid` is None when the
    settings have no Wi-Fi."""
    if has_route:
        return (
            "The network works, but the internet can't be reached\n"
            f"  ({PACKAGE_SERVER[0]}). Check DNS and the firewall for this network."
        )
    if ssid is None:
        return "No network cable is connected, and no Wi-Fi is set up (PK_WIFI_SSID in .env)."
    if not cards:
        return "No Wi-Fi card was found, and no network cable is connected."
    if "WRONG_KEY" in wifi_log or "pre-shared key may be incorrect" in wifi_log:
        return f'The password for the Wi-Fi "{ssid}" is wrong (PK_WIFI_PSK in .env).'
    if "CTRL-EVENT-CONNECTED" in wifi_log:
        return f'Connected to the Wi-Fi "{ssid}", but it gave the tablet no address (DHCP).'
    if "Trying to associate" in wifi_log or "ASSOC-REJECT" in wifi_log:
        return f'The Wi-Fi "{ssid}" was found, but refused the connection.'
    return f'The Wi-Fi "{ssid}" was not found (PK_WIFI_SSID in .env).'


def main():
    with open(AUTOINSTALL) as f:
        doc = yaml.safe_load(f)
    wanted = "wifis" in doc.get("autoinstall", doc)["network"]
    cards = wifi_cards()
    log(f"Wi-Fi cards: {', '.join(cards) or 'none'}; Wi-Fi in the settings: {'yes' if wanted else 'no'}")
    if cards and wanted:
        install_wpa_supplicant()
        unblock_radios()

    net = use_wifi_card(doc, cards)
    with open(AUTOINSTALL, "w") as f:
        yaml.safe_dump(doc, f, sort_keys=False)

    wrap_netplan()
    fd = os.open(NETPLAN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        yaml.safe_dump({"network": net}, f, sort_keys=False)
    run(NETPLAN, "apply")

    deadline = time.monotonic() + ONLINE_TIMEOUT_S
    while time.monotonic() < deadline:
        if online():
            log("online")
            return 0
        time.sleep(2)

    card = cards[0] if cards else ""
    ssid = None  # no Wi-Fi in the settings
    if wanted:
        ssid = next(iter(net["wifis"][card]["access-points"])) if cards else ""
    wifi_log = subprocess.run(
        ["journalctl", "-b", "--no-pager", "-o", "cat", "-u", f"netplan-wpa-{card}.service"],
        capture_output=True, text=True, check=False,
    ).stdout
    routes = subprocess.run(["ip", "route", "show", "default"], capture_output=True, text=True, check=False).stdout
    report(explain(cards, ssid, wifi_log, bool(routes.strip())))
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001 - whatever it is, say so on the screen
        report(f"Setting up the network failed: {e}")
        raise
