#!/bin/sh
# Runs in a test VM (test-vm.sh --wifi): in the live installer before the real early-commands, and
# again in the installed system, when it starts.
# Simulates a Wi-Fi card (wlan0) and an access point (wlan1), and hides the wired network behind
# the access point, so the installer can only get online over Wi-Fi.
set -ex
# Move the wired interface into its own network namespace, where the installer can't see it, and
# bridge it to the access point: wlan0 ~radio~ wlan1 - br0 - ap0 = ap1 - br1 - wired
udevadm settle
ip netns add uplink
ip link add ap0 type veth peer name ap1 netns uplink
ip -n uplink link add br1 type bridge
ip -n uplink link set ap1 master br1 up
for path in /sys/class/net/en*; do
  nic=${path##*/}
  ip link set "$nic" netns uplink
  ip -n uplink link set "$nic" master br1 up
done
ip -n uplink link set br1 up
modprobe mac80211_hwsim radios=2
udevadm settle
ip link add br0 type bridge
for nic in ap0 br0 wlan1; do echo 1 >"/proc/sys/net/ipv6/conf/$nic/disable_ipv6"; done
ip link set ap0 master br0 up
ip link set br0 up

# The access point needs wpa_supplicant. Unpack a private copy, so that the installer itself
# still has to cope without it, as on a real tablet.
mkdir -p /tmp/ap
wpa=/usr/sbin/wpa_supplicant
if [ ! -x $wpa ]; then
  for deb in /cdrom/pool/main/w/wpa/wpasupplicant_*.deb /cdrom/pool/main/p/pcsc-lite/libpcsclite1_*.deb; do
    dpkg-deb -x "$deb" /tmp/ap
  done
  wpa=/tmp/ap/usr/sbin/wpa_supplicant
fi
cat >/tmp/ap/ap.conf <<'CONF'
network={
  ssid="no-wifi-in-the-vm"
  psk="not-a-real-password"
  mode=2
  frequency=2412
  key_mgmt=WPA-PSK
  proto=RSN
  pairwise=CCMP
}
CONF
LD_LIBRARY_PATH=/tmp/ap/usr/lib/x86_64-linux-gnu \
  $wpa -B -D nl80211 -i wlan1 -b br0 -c /tmp/ap/ap.conf -f /tmp/ap/ap.log
# It can only join the bridge once it's really an access point, a moment later.
for _ in $(seq 20); do ip link set wlan1 master br0 2>/dev/null && break; sleep 0.5; done
ip link show master br0 | grep -q wlan1
# For the test's log: which way out does the machine have, every 10 seconds?
(while sleep 10; do
  echo "test-wifi: address: $(ip -4 -o addr show wlan0 | awk '{print $4}'); route: $(ip route show default | head -1)" >/dev/ttyS0
done) >/dev/null 2>&1 &
echo "test: simulated Wi-Fi network is up"
