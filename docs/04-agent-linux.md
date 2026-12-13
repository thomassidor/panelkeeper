# 04 — Linux agent and USB installer

Tested on: Dell Venue 11 Pro 7130 vPro (x86-64), called the tested tablet below. Should work on any x86-64 tablet or mini-PC with a touchscreen; [hardware.md](hardware.md) lists tested hardware and known limits.

## Part A — USB installer (`installer-linux/`)

### Goal
You flash a stock **Ubuntu Server 24.04 LTS** ISO to a USB stick, run one script that adds the config, boot the tablet from it, confirm the wipe with one long touch, and walk away. When it's done, the tablet shows the kiosk and appears online in the controller.

### Mechanism
Ubuntu autoinstall (Subiquity) with a NoCloud datasource:
- `installer-linux/build.sh` reads `installer-linux/.env` and renders `autoinstall.yaml` from `autoinstall.yaml.tmpl`.
- Two supported delivery methods (document both, default to A):
  - **A. Remastered ISO:** `build.sh --iso ubuntu-24.04.x-live-server-amd64.iso` produces `panelkeeper-installer.iso` with `autoinstall.yaml` at the ISO root and the GRUB entry set to `autoinstall` with a short timeout. Use `xorriso`; no root needed. Flash it with balenaEtcher or Rufus.
  - **B. Second partition:** `build.sh --cidata` writes `out/cidata/`. Write the stock ISO, then add a FAT partition labelled `CIDATA` and copy `out/cidata/` onto it: `user-data`, `meta-data` and the `panelkeeper/` payload, which holds the agent tarball (about 64 MB). So make the partition at least about 100 MB. Fallback if remastering fails.
- `build.sh` refuses to run if any required `.env` value is missing and never echoes secrets. It also refuses an `http://` `PK_CONTROLLER_URL`, over which the tablet would send its setup code and credentials unencrypted, unless `--insecure` is given (a test controller; `test-vm.sh` uses it).

### `.env` (gitignored; `.env.example` committed)
```
PK_HOSTNAME=panel-hallway
PK_WIFI_SSID=IoT
PK_WIFI_PSK=…
PK_WIFI_COUNTRY=US
PK_ADMIN_USER=pkadmin
PK_ADMIN_SSH_PUBKEY="ssh-ed25519 AAAA…"
PK_SSH=on            # optional: on (default), lan or off (Decision 36)
PK_CONTROLLER_URL=https://panelkeeper.home.example
PK_ENROLLMENT_TOKEN=pk_enr_…
PK_DEVICE_NAME=hallway
PK_TIMEZONE=Etc/UTC
PK_KEYBOARD=us
PK_AGENT_TARBALL=../agent-linux/dist/panelkeeper-agent-linux-x64.tar.gz   # bundled on the stick
```

### What autoinstall does
1. Network: `wifis` in netplan for `PK_WIFI_SSID`; Ethernet via DHCP also enabled (fallback adapter). Before it offers to erase anything, the installer gets online itself (`network-up.py`, Decision 15) and needs to reach `archive.ubuntu.com` on port 80 within 90 seconds. Later, `setup-target.sh` also needs `dl.google.com` for Chrome. If the machine has no Wi-Fi card at install time, the Wi-Fi entry is dropped, so the installed system has no Wi-Fi config (Decision 3). The three `PK_WIFI_…` settings are optional, all or none: without them there is no Wi-Fi entry at all, and the installer and the tablet use a network cable only.
2. Storage: whole-disk, LVM off, ext4. **Wipes the internal disk** — README must say so in bold. Before anything touches a disk, the installer asks for a confirmation (Decision 13). If it can't install (no internet, no internal disk), it shows why and powers off after at most 5 minutes, with nothing erased.
3. Identity: `PK_ADMIN_USER` with SSH key only (no password login over SSH); a random console password printed nowhere (recovery = reinstall).
4. `ssh: install-server: true`, `allow-pw: false`. With `PK_SSH=lan`, `setup-target.sh` limits logins to private addresses; with `off`, it masks sshd (Decision 36).
5. Packages: `sway ffmpeg i965-va-driver intel-media-va-driver iw wpasupplicant polkitd unattended-upgrades curl` (sway replaced `cage wlr-randr`, Decision 26).
   - Google Chrome stable comes from Google's apt repo, which `setup-target.sh` adds (Decision 1).
   - Node.js 24 LTS comes bundled in the agent tarball (Decision 2).
6. `late-commands`: copy the payload (the `panelkeeper/` folder: agent tarball, `bootstrap.json`, admin user name, `setup-target.sh` and the installer's own scripts) from the install media to `/opt/panelkeeper/install` (mode 700; `setup-target.sh` removes it when it ends, also when it fails), then run `setup-target.sh` in the new system. It creates the users, installs Chrome, unpacks the agent to `/opt/panelkeeper/releases/<version>`, creates the `current` symlink, copies the tarball's `rootfs/` system files into place, writes `/etc/panelkeeper/bootstrap.json` `{controllerUrl, enrollmentToken, name}` (mode 600), and enables `panelkeeper-agent.service`, `panelkeeper-kiosk.service`, `panelkeeper-power.service`, `panelkeeper-update.path` and `panelkeeper-update-recover.service`.
7. Power: disable suspend/hibernate (`systemd-logind` HandleLidSwitch etc. → ignore; mask sleep targets). `panelkeeper-power.service` saves power while the tablet runs (Decision 20).
8. Unattended-upgrades installs Ubuntu's security updates and Chrome's nightly, and reboots at 03:30 when an update needs it. The time is fixed in `/etc/apt/apt.conf.d/52panelkeeper-unattended-upgrades`; the agent doesn't apply `updates.osWindow` (Decision 9).

### Testing (mandatory before an installer goes on a real tablet)
`installer-linux/test-vm.sh` boots the built ISO in QEMU (UEFI via OVMF, virtio disk, user-mode networking, no Wi-Fi card and no Wi-Fi settings, so the cable-only path is tested) against a demo controller run by Node in WSL (Decision 10), and asserts that the VM enrols and reaches `online` within 20 minutes of the script's start (install and first boot together). The VM has a touchscreen (`virtio-multitouch-pci`). It then requires the kiosk to report the controller's `/welcome` page loaded, checks that sshd refuses a login from a public address (the VM is installed with `PK_SSH=lan`, Decision 36), that no user is in the `input` group while the agent and sway both have the touchscreen (Decision 35) and that Chrome refuses a `file://` page and DevTools (Decision 34), and turns the screen to rotation 90: the kiosk must come back without restarting again, showing a portrait page. Run headless in CI-like fashion; screenshot the VM console via QMP at the end. `--cancel` checks the other answer: nobody confirms, and the VM must power off by itself with nothing written to its disk. `--wifi` installs over a simulated Wi-Fi network (Decision 15). The host needs `qemu-system-x86 qemu-utils ovmf xorriso python3 openssl ssh-keygen curl` and access to `/dev/kvm`; `--wifi` also needs `python3-yaml`. `--saved` reuses the system the last full run installed, to try the steps after the install faster; it doesn't count as the test, because it skips the installer.

## Part B — Kiosk stack

```
systemd
 ├── panelkeeper-kiosk.service   → /opt/panelkeeper/bin/kiosk → sway (generated config) → kiosk-session → google-chrome-stable --kiosk …
 │                                  runs as user `kiosk` on tty1, auto-restarts
 ├── panelkeeper-agent.service   → /opt/panelkeeper/current/node /opt/panelkeeper/current/agent.mjs   (user `panelkeeper`, member of video,render groups)
 ├── panelkeeper-power.service   → /opt/panelkeeper/lib/power.py at boot (root, Decision 20)
 ├── panelkeeper-update.path     → panelkeeper-update.service → /opt/panelkeeper/lib/update.py (root, Decision 18)
 └── panelkeeper-update-recover.service → update.py at boot, before the agent: undoes an update a power cut interrupted
```
- Chrome flags (`kiosk-session`): `--kiosk --ozone-platform=wayland --user-data-dir=/var/lib/panelkeeper-kiosk/chrome --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --force-device-scale-factor=<PK_ZOOM> --noerrdialogs --disable-session-crashed-bubble --disable-infobars --no-first-run --no-default-browser-check --password-store=basic --overscroll-history-navigation=0 --disable-pinch --autoplay-policy=no-user-gesture-required --check-for-update-interval=31536000`. Touch works without `--touch-events`.
- Initial URL: a local status page served by the agent on `127.0.0.1:8471` ("Connecting to controller…", device name, IP). The agent navigates to the configured URL once config arrives. When the controller turns the panel away (close code 4003 "Panel not registered" or 4010 "Update required", `02-protocol.md` §1) the status page covers the configured one again, until the controller accepts the panel.
- Screen rotation: from config `linux.rotation` (`normal|90|180|270`, turning the picture clockwise), set in sway's config when the kiosk starts, with the touchscreen turned to match (Decision 24). A tablet's accelerometer is ignored in v1.

## Part C — Agent (`agent-linux/`)

Node.js 24 LTS, TypeScript, shares `packages/protocol`.

### Modules
| Module | Responsibility | Implementation |
|---|---|---|
| `connection` | Enrollment, WS, backoff, message routing | `ws` |
| `config` | Persist last config to `/var/lib/panelkeeper/config.json`, apply diff, schedule | |
| `display` | Brightness and power | `/sys/class/backlight/*/brightness` (needs udev rule granting group write); power off = backlight 0 (plus `bl_power` 4 for `offMode: off`) and a black overlay in the page (Decision 6) |
| `kiosk` | Navigate, reload, clear cache, detect load errors, touch events | Chrome DevTools Protocol over `ws` (a ~100-line client, `cdp.ts`); `Page.navigate`, `Page.reload`, `Network.clearBrowserCache`, `Page.loadEventFired`, `Runtime` binding for touch |
| `screen` | Capture and stream | CDP `Page.startScreencast` (JPEG) — captures exactly the kiosk, scaled, without disturbing the display (Decision 5) |
| `camera` | Snapshot and stream | One `ffmpeg -f v4l2 -input_format mjpeg … -c:v copy` per open camera, split on JPEG SOI/EOI markers, and one more per viewer for what it wants: JPEG or H.264 (Decision 21), turned by `cameras.<id>.rotation` (Decision 27); detect devices from `/sys/class/video4linux` (capture nodes only: `index` 0) |
| `encoder` | Finds a hardware H.264 encoder that works | `ffmpeg` with VAAPI on `/dev/dri/renderD*` |
| `detection` | Watches a camera for people (`camera.detect`) | `packages/detect`: ONNX Runtime with YOLOX-nano, ffmpeg for the pictures (Decision 23) |
| `telemetry` | Battery (`/sys/class/power_supply`), temps (`/sys/class/thermal`), Wi-Fi (`iw dev`), uptime, memory, disk | |
| `update` | OTA per protocol §7: downloads, and asks the updater to install | The updater is `rootfs/opt/panelkeeper/lib/update.py` (Decision 18) |
| `exec` | `system.exec` | `child_process.execFile` with timeout, no shell, gated by config; as root through `sudo` and `systemd-run` (Decision 29) |
| `localui` | Status page on 127.0.0.1:8471 | |

### Wake on touch
The agent reads the touchscreen's evdev device all the time (`/dev/input/event*`, read by a `cat` process and parsed by the agent, Decision 17). Every touch updates `lastInteractionAt` and emits `event touch` (at most one per 10 s). When the screen is "off" (backlight 0 and the black overlay, Decision 6) and config `display.wakeOnTouch` is true, a touch turns it on; with `wakeOnTouch` false the screen stays off.

### Updates
The agent downloads an update to `/var/lib/panelkeeper` and leaves a request; the root updater (`/opt/panelkeeper/lib/update.py`, Decision 18) installs it. The updater refuses a package over 1 GB, a version that is already installed, a package without `rootfs/opt/panelkeeper/update-key.pem` (its system files replace the tablet's, key included), and any update when `/opt/panelkeeper` has less than 600 MB free. It checks the signature, unpacks the release, installs its system files, switches `current` and restarts the agent. It restarts the kiosk only if the release changed or removed a system file. Then the update must pass two checks, or everything is put back and the old version reports `agent.updateFailed`:
- the new agent must be accepted by the controller within 60 seconds;
- if the kiosk was restarted, it must still be running, without having restarted again, about 10 seconds after the switch.

### Battery protection
On start, if `charge_control_end_threshold` exists, write `config.linux.chargeLimit` (default 80). Report `battery.health` from sysfs if available.

### Permissions
- udev rules: backlight writable by group `video`; touchscreens readable by group `panelkeeper` (Decision 35).
- `panelkeeper` user in `video`, and `render` for the video encoder. Not in `input`: a udev rule lets it read touchscreens, and nothing else (Decision 35). `device.reboot` via a polkit rule allowing `org.freedesktop.login1.reboot` for that user. `system.exec` runs as `panelkeeper` (not root) unless config `linux.execAsRoot: true`, implemented via a sudoers entry the owner adds by hand, which lets the agent run any command as root, and `systemd-run` (Decisions 7 and 29) — off by default.

### Tests
- Unit tests with mocked sysfs (temp dir) and mocked CDP.
- The QEMU test from Part A covers the integrated path (no backlight/camera in VM; agent must degrade gracefully and not report those capabilities).

### Decisions

1. **Google Chrome stable from Google's apt repo**, not the Chromium snap or Debian's Chromium. The
   snap's confinement fights `cage` (Wayland socket and DRM access from a system service) and
   `--user-data-dir` outside `~/snap`; Debian's package on Ubuntu needs apt pinning against a
   foreign release and lags on security fixes. Chrome's .deb runs under `cage` with
   `--ozone-platform=wayland` and `--remote-debugging-port`, and its repo is in
   unattended-upgrades, so it stays patched. Its profile lives in the `kiosk` user's home,
   `/var/lib/panelkeeper-kiosk/chrome` (Chrome ≥136 only allows remote debugging with a
   non-default profile anyway). (Since then Chrome runs under sway instead of `cage`, with the
   same flags: see Decision 26.)
2. **Node is bundled with the agent.** The tarball holds the official Node 24 linux-x64 binary
   (SHA-256 checked against nodejs.org's `SHASUMS256.txt` at build time), `agent.mjs` (the agent
   and its workspace packages bundled by esbuild) and `VERSION`. No NodeSource, and an agent
   update (M5) can update Node with it. It also holds `rootfs/` (Decision 18), and since
   Decision 23 a `node_modules/` with ONNX Runtime, which esbuild can't bundle, and `model/`:
   everything else is in `agent.mjs`. (Since then the Node release and its SHA-256 are pinned in
   `agent-linux/scripts/node-pin.ts`, so two builds of a commit bundle the same Node;
   `pnpm --filter @panelkeeper/agent-linux update-node` moves the pin to the newest Node 24
   release, as a change to review and commit. Dependabot can't, because the binary isn't a
   package.)
3. **Wi-Fi: only the WPA PSK is written.** `build.sh` derives the 256-bit PSK from SSID and
   passphrase (PBKDF2, as `wpa_passphrase` does) and puts that into netplan, so the passphrase
   itself never reaches the ISO or the tablet. netplan's networkd backend needs the Wi-Fi interface
   by name, not `match:`, and `netplan apply` fails when a named interface doesn't exist. So an
   `early-command` rewrites `/autoinstall.yaml` (Subiquity re-reads it after early commands): the
   Wi-Fi entry gets the detected interface name, or is dropped when there is no Wi-Fi card.
4. **The installer powers off when done** (`shutdown: poweroff`) instead of rebooting, so a stick
   left in can't start the install, and the wipe, again. You pull the stick and power it on.
5. **Screenshots and screen streams use `Page.startScreencast`**, not `Page.captureScreenshot`.
   Chrome scales a screenshot by briefly resizing the page on the real display, so the tested
   tablet flickered whenever the admin UI showed its screen. A screencast doesn't touch the display. It
   sends a frame at once and then only when the page changes, so a stream repeats the last frame
   every second, and a screenshot is the first frame of a short screencast.
6. **Screen off = backlight off plus a black overlay.** The agent injects a full-screen black
   element into the page while the screen is off. It swallows the touch that wakes the screen (so
   the wake-up tap doesn't press a button on the dashboard) and makes the screen black where there
   is no backlight control (VMs, some panels). Turning the output off (`swaymsg output … power
   off`) isn't used in v1: it's untested whether the wake-up touch still arrives with the only
   output off.
7. **Sudo.** The admin user logs in with an SSH key only and has no known password, so it gets
   passwordless sudo (`/etc/sudoers.d/90-panelkeeper-admin`); the SSH key is the credential.
   The `panelkeeper` user gets no sudo by default: `linux.execAsRoot` uses `sudo -n` (with
   `systemd-run`, Decision 29), and reports `forbidden` until the owner adds
   `/etc/sudoers.d/panelkeeper-exec` by hand.
   Rebooting and restarting the kiosk go through polkit rules for that user only.
8. **The Dell Venue 11 Pro's charge limit is in its BIOS** (Dell "Primarily AC use"), which doesn't expose
   `charge_control_end_threshold`. The agent writes the threshold where sysfs has it and
   otherwise does nothing; `battery.health` reports the wear (full vs design capacity).
9. **Unattended-upgrades reboots at 03:30**, inside the default `updates.osWindow`. The agent runs
   unprivileged and can't rewrite apt's config, so a different window from config isn't applied in
   v1.
10. **The VM test runs the controller in WSL**, not in Docker: it's the demo controller (in-memory)
    run by the same Linux Node binary that ships in the tarball. The VM reaches it as
    `10.0.2.2` through QEMU user-mode networking. Docker Desktop's ports aren't reachable from
    a VM inside WSL without extra setup.
11. **Rotation and zoom restart the kiosk browser.** The agent writes them to
    `/var/lib/panelkeeper/kiosk.env` and restarts `panelkeeper-kiosk.service` (allowed by
    polkit) when they change; the launcher applies them with sway's `output * transform`
    (Decision 24) and Chrome's `--force-device-scale-factor`.
12. **`agent.update` is reported as a capability only where the updater is installed** (Decision 18).
13. **The installer asks before it erases the disk** (added after M2's VM test, so a stick booted
    by accident on a PC erases nothing). The first early-command runs `confirm-wipe.py`. It
    shows the disk it will erase on its own console and waits for a finger on the touchscreen,
    or any key or mouse button, held for 3 seconds. A long hold, not a tap, so a stray touch
    or keypress doesn't count. The power button never counts. It reads `/dev/input/event*`
    directly, so a touch-only tablet can answer, and it picks up a keyboard plugged in while it
    waits. No confirmation within 10 minutes, or the script failing, powers the machine off
    before Subiquity touches a disk. The GRUB menu still starts by itself after 5 seconds,
    because a tablet without a keyboard can't choose a GRUB entry. The VM test confirms by
    holding Shift through QMP, after seeing the notice on the serial port.
    The disk is the largest one that is neither the install media nor removable nor attached
    by USB (`/sys/block/*/removable`, and `/usb` in its place in the device tree, since USB hard
    disks often say they aren't removable) nor an SD card (`device/type` reads `SD`; eMMC reads
    `MMC`): the kernel never marks an MMC disk removable, and a card reader built into the
    machine isn't on USB, so a card in it would otherwise count as internal. Once confirmed, it is pinned in `/autoinstall.yaml`
    (`storage.layout.match.path`), so Subiquity erases the disk that was shown rather than
    choosing again. Without such a disk it says so and powers off. (Until 0.2.0 Subiquity chose
    the largest disk itself, which could be an external USB drive.)
14. **The image leaves out the NVIDIA drivers**, so it fits a 4 GB stick (3.4 GB instead of 4.1).
    `build.sh` drops `/pool/restricted/*nvidia*` from the ISO. Nothing that gets installed
    depends on them, and the tested tablet has Intel graphics. It warns if the image grows past
    3.8 GB again. The VM test boots the image as a USB stick rather than a CD, because that is
    how tablets boot it.
15. **The installer gets online itself before it offers to erase anything** (`network-up.py`,
    the first thing the early-command runs). The first install on the tested tablet erased the disk and
    then failed, because Subiquity can't get online over Wi-Fi in an unattended install. The live
    system has no `wpa_supplicant`; Subiquity starts installing it in the background but
    connects without waiting, gives up after 10 seconds, and then only uses the packages on the
    stick. The script installs `wpa_supplicant` from the stick, connects, and wraps
    `netplan apply` so that Subiquity's own attempt waits for a default route. If the Ubuntu
    package server can't be reached, `confirm-wipe.py` shows why (wrong password, network not
    found, no address, no internet) and powers off with nothing erased. `test-vm.sh --wifi`
    tests this with a simulated access point (`mac80211_hwsim`), including the first restart.
16. **Google Translate is off**, through a Chrome policy
    (`/etc/opt/chrome/policies/managed/panelkeeper.json`). The `TranslateUI` flag it replaces no
    longer works, so Chrome offered to translate the kiosk's pages on the tested tablet.
    (Since then the same policy blocks `file://`, Decision 34.)
17. **A `cat` process reads the touchscreen.** Reading its evdev node from Node blocks one of the
    four file threads until somebody touches the screen, and can't be interrupted. On the tested
    tablet the agent therefore took 90 seconds to stop, until systemd killed it. Each failed enrollment
    also left one thread blocked, so after four of them the agent's DNS lookups hung and it
    stopped retrying until the screen was touched.
18. **Updates are installed by a small root service, not by the agent.** The agent is unprivileged
    and can't write `/opt/panelkeeper` or `/etc`. It downloads the update to
    `/var/lib/panelkeeper` and leaves a request there. `panelkeeper-update.path` sees the request
    and runs `/opt/panelkeeper/lib/update.py`, which:
    - copies the package out of the agent's reach and checks its signature against
      `/opt/panelkeeper/update-key.pem`. The key comes with the installer, not from enrollment,
      so neither the agent nor the controller can make a tablet run anything unsigned. It isn't
      in the repository: the build writes it into the tarball's `rootfs/` from the signing key
      (`pnpm signing-key`), the installer copies it from there, and so does every update.
      `release:linux` refuses a tarball whose key isn't the one it signs with, and the updater
      refuses a release without a key, because either would lock the tablet out of updates
      (precisely: it refuses a release that has a `rootfs/` without the key. A release with no
      `rootfs/` at all passes this check, but then counts as dropping every system file, key
      included. Releases built by `release:linux` always have a `rootfs/`);
    - replaces the system files too. The package is the agent tarball plus
      `installer-linux/rootfs`, so Chrome policies, systemd units and the kiosk scripts update
      the same way. Files that a release no longer has are removed. New Ubuntu packages are not
      installed this way;
    - switches `current`, restarts the agent, and restarts the kiosk if a system file changed;
    - waits up to 60 seconds for the new agent to be accepted by the controller, and checks that
      the kiosk stays up. If not, it restores every file and the old version, which then reports
      why. Units that the release dropped, and so disabled and stopped, are enabled and started
      again if they were before (`trial.json` lists them). If the tablet loses power meanwhile, `panelkeeper-update-recover.service` restores it
      at the next boot, before the agent starts.

    It is Python with only what Ubuntu itself installs (`python3`, `openssl`), so no update to
    the agent or its Node can break the thing that undoes updates. An update whose own updater
    doesn't start is refused. The release before the current one is kept on disk; older ones are
    deleted.
19. **Versions are `<base>-<commit>`**, e.g. `0.2.0-ba3c5ad` (`agent-linux/src/version.ts` has the
    base), so every build has its own version without a manual bump. `pnpm release:linux`
    refuses uncommitted changes. (Since then `--allow-dirty` lets it build them anyway, as
    `<base>-<commit>-dirty-<YYYYMMDDHHMMSS>` in UTC, so two such builds still differ.
    `pnpm update:tablets` always passes `--allow-dirty` and writes
    `agent-linux/dist/update.pkupdate`.)
20. **Power saving is a short root script, not TLP or `powertop --auto-tune`.**
    `panelkeeper-power.service` runs `/opt/panelkeeper/lib/power.py` at each boot. Those tools
    also let the touchscreen and other devices sleep, which can break them; this only touches
    - the CPU: the `powersave` governor, and the most efficient energy setting;
    - Wi-Fi power saving;
    - SATA and PCIe link power saving (not SATA's `min_power`, which can lose data). (Since
      then off unless turned on, Decision 37.)
    - the sound hardware, and autosuspend for USB cameras.

    The screen's brightness is never touched. Turbo stays on: without it the CPU takes longer over
    the same work. If something gets flaky, `/etc/panelkeeper-power.json` turns a part off, or
    turbo off: `{"wifi": false, "noTurbo": true}`. The parts are `cpu`, `noTurbo`, `wifi`,
    `sata`, `pcie`, `audio` and `cameras`. Then run
    `sudo systemctl restart panelkeeper-power`. Updates leave that file alone.

    Stopping the service puts back the values from before, so undoing an update undoes the power
    saving too. `journalctl -u panelkeeper-power` shows what it changed.
21. **Video is encoded on the graphics chip, by ffmpeg with VAAPI**, which is what the tested
    tablet's Haswell graphics have. At start the agent encodes a few pictures as a test, and reports
    `camera.h264` only if that works; otherwise the controller encodes. If it doesn't, the log
    says why (`video encoder: no (…)`), and it tries again whenever it connects. It needs the
    driver package `i965-va-driver` (newer Intel chips: `intel-media-va-driver`). Ubuntu's
    ffmpeg recommends both, so tablets installed before this probably have them. If not:
    `sudo apt install i965-va-driver`, as updates don't install packages.

    Only one process can have a camera open, so one ffmpeg reads it, at 1280×720, and each
    viewer has another to make JPEGs or H.264 of its pictures. Before this, a snapshot failed
    while somebody watched the camera.

    The agent looks at the hardware, which includes this test, before it opens the connection,
    not after: the controller hangs up if the hello isn't the first message, or takes over 5
    seconds.

22. **Cameras are called "Front camera" and "Rear camera"** where that can be told: from the firmware's `physical_location/panel` on the camera's USB device, else from its name: "rear", "back" or "world" in it means rear, "front" or "user" front. If a tablet has a rear camera and one other camera, the other is the front one. Otherwise the label is the name up to its colon, with spaces for underscores: UVC names repeat themselves, and V4L2 cuts them at 31 characters (`Integrated_Webcam_8M: Rear Inte`). Labels that are the same get a number.

23. **People are looked for on the tablet** (December 2026), with the controller's code (`packages/detect`, see `03-controller.md` Decision 24): two pictures a second, 640 wide, from the shared camera, one thread, about 16 ms a picture on a desktop. The agent reports `camera.detect` when the model loads, and watches the camera that `detection.cameraId` names unless `where` is "controller". It wakes the screen through the core, as a command would, so the state stays right.
    The release carries ONNX Runtime's Linux x64 files in `node_modules/` (47 MB) and the model in `model/`, next to `agent.mjs`; the tarball grew from 46 to 64 MB. The updater and the installer unpack whatever the tarball holds, so neither changed.

24. **Rotation is set in sway's config at start, and sway turns the touchscreen with it.** The
    launcher (`/opt/panelkeeper/bin/kiosk`) writes a fresh config with `kiosk-config` each time
    the kiosk starts: `output * transform` from `PK_ROTATION`, and `input type:touch
    map_to_output <panel>` (the built-in eDP/LVDS/DSI panel from `/sys/class/drm`, else the first
    connected screen), which is what makes wlroots turn touches with the picture. Rotation `N`
    turns the picture `N` degrees clockwise on the panel, the same way Android's
    `android.rotation` does (`05-agent-android.md`). sway's `output transform` turns clockwise
    too, so `kiosk-config` passes the value straight through. Raw wlroots transforms, as
    `wlr-randr` sets them, go the other way (transform 90 is counter-clockwise, as the Wayland
    spec says): under cage the launcher had to swap 90 and 270, and carrying that swap over to
    sway turned the VM test's picture the wrong way. Checked on the tested tablet: 180 shows the right way
    up and taps land under the finger. Not yet checked there: 90/270.

    History: rotation first ran `wlr-randr --transform` inside cage, with the touchscreen turned by
    a libinput calibration matrix from a udev rule, because cage doesn't tie a touchscreen to its
    output. On the tested tablet, cage 0.1.5 (Ubuntu 24.04) aborted on every `wlr-randr` change
    (`wlr_scene_output_layout_add_output: Assertion 'solo->scene_output != so' failed`), so the
    kiosk crashed every 2 s whenever it was rotated (Decision 26).

25. **Connecting to Chrome's DevTools times out at every step** (5 s for the target list and for
    the WebSocket handshake). On the tested tablet, after the kiosk restarted to apply a rotation, Chrome
    took the agent's handshake while still starting and never answered. With no timeout,
    `CdpClient.connect()` never settled, so the agent never tried again and the screen stayed on
    the local start page. Now the attempt fails and is retried 2 s later.

26. **The kiosk runs under sway, not cage** (December 2026). cage 0.1.5, the version in Ubuntu
    24.04, crashes whenever an output setting changes at runtime (Decision 24), and has no way to
    set a rotation at start. sway reads the rotation and the touchscreen mapping from its config
    at start, so nothing changes the output while it runs. The generated config keeps it a
    kiosk: no bar, no borders, no key bindings (so no way out of Chrome), no Xwayland, and the
    pointer hidden after 1 s. When Chrome exits, `kiosk-session` runs `swaymsg exit` so systemd
    restarts the whole kiosk, as it did when cage exited with its only client. VT switching
    (Ctrl+Alt+F2) still works. Tablets installed with cage need `sway` installed once by hand
    before the update that switches (updates don't install packages); without it the kiosk
    doesn't start and the update undoes itself (Decision 18).
27. **A camera's picture is turned in each viewer's ffmpeg**, by a filter ahead of the scaling (`transpose=clock`, `hflip,vflip`, `transpose=cclock`), so `maxWidth` is the width of the turned picture. The camera's own ffmpeg copies its JPEGs untouched, as before. A viewer takes the rotation it starts with: a stream that is running keeps it until it is started again (the device page starts its picture again when the rotation changes). Person detection starts again at once, because it needs people upright. Decision 24's sway transform has nothing to do with it: the cameras don't follow the screen (`02-protocol.md` Decision 16).
28. **The local pages follow `docs/design.md` §6** (December 2026). The start page (`localui.ts`) has the night colours, the mark (pulsing while it connects, unlit when something is wrong) and the panel's name large. When the page doesn't load, the kiosk sends Chrome to the local `/error` page instead of leaving Chrome's own: it says why in plain words (the same list as the Android app's), when it tries again, and has a *Try now* button, which calls the `pkRetry` DevTools binding so the agent loads the page again. `kiosk.error` still carries Chrome's message, and that page's load doesn't count as the page loading. After a crash Chrome's own page stays.
29. **Root commands run in a unit of their own, through `systemd-run`.** With
    `linux.execAsRoot`, `system.exec` runs `sudo -n /usr/bin/systemd-run --wait --pipe --quiet
    --collect --property=RuntimeMaxSec=<timeout> -- <argv>`, still without a shell. A child of
    the agent inherits its sandbox, where `ProtectSystem=full` makes `/usr`, `/boot` and `/etc`
    read-only even for root (and `ProtectHome` hides `/root`), so `sudo apt install …`, which
    Decisions 21 and 26 ask for, failed. systemd starts the command outside the sandbox, passes
    its output and exit code back, and stops it at the timeout, which killing `sudo` wouldn't.
    The agent restarting doesn't cut it off. The sudoers entry has to allow `systemd-run`, e.g.
    `panelkeeper ALL=(root) NOPASSWD: /usr/bin/systemd-run` (`sudo visudo -f
    /etc/sudoers.d/panelkeeper-exec`). That is root for any command, which is what
    `execAsRoot` means; only the admin can turn it on (`03-controller.md` Decision 26). An entry
    that names commands directly (`/usr/bin/apt`) no longer matches; one can still be narrowed
    by matching the `systemd-run` command line with sudoers wildcards.

30. **The touch reporter lives in an isolated world** (December 2026). `pkTouch` is bound only in a DevTools world named `panelkeeper`, where the script that listens for taps runs (`Page.addScriptToEvaluateOnNewDocument` with `worldName`). The page shares the DOM and its events with that world but can't reach its globals, so a dashboard can't fake touches to keep the screen awake or tell Homey someone is there. `pkRetry` stays in the page's world, because the error page's own button calls it, and counts only while that page is showing. The local page on 127.0.0.1:8471 answers only requests addressed to `127.0.0.1` or `localhost`, so a site that points its own name at 127.0.0.1 can't read the panel's name and address from `/status`.
31. **A config is applied part by part** (December 2026). The kiosk, the charge limit, `kiosk.env` and person detection are each tried even when one before them failed, and `config.applied` names what failed. The charge limit is compared with the one last set, not with the previous config's, so a failure is tried again with the next config. An `agent.updateFailed` that couldn't be sent, because the agent was offline, is sent on the next connect instead of being marked as told.

32. **The agent's unit is hardened where it costs nothing** (December 2026). Besides `ProtectSystem=full`, `ProtectHome` and `PrivateTmp`, `panelkeeper-agent.service` has `ProtectKernelModules`, `ProtectControlGroups`, `ProtectClock`, `RestrictNamespaces`, `LockPersonality`, `RestrictRealtime`, `SystemCallArchitectures=native` and `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK` (`iw` uses netlink). Left out: `NoNewPrivileges`, because `execAsRoot` runs sudo (Decision 29); with `User=`, systemd 255 doesn't imply it for the settings above. Also left out: `ProtectKernelTunables` (the agent writes the backlight and charge limit in /sys), `PrivateDevices` (cameras, graphics chip, touch), `MemoryDenyWriteExecute` (Node's JIT) and a `UMask` (the kiosk user reads `kiosk.env`, written with the default mode). The kiosk launcher reads `kiosk.env` rather than running it, since another user writes it: only `PK_ROTATION` (normal, 90, 180, 270) and `PK_ZOOM` (a decimal number), anything else is ignored.
33. **The kiosk types with the installed keyboard layout** (December 2026). sway used `us` whatever `PK_KEYBOARD` said, so a USB keyboard at the tablet typed the wrong characters elsewhere. `kiosk-config` now writes `input type:keyboard xkb_layout` (and `xkb_variant`, if set) from `XKBLAYOUT` and `XKBVARIANT` in `/etc/default/keyboard`, which Ubuntu's installer writes from autoinstall's `keyboard.layout`. It reads that file rather than a copy of `PK_KEYBOARD`, so tablets installed before this get the layout with the next agent update, and a layout changed later with `dpkg-reconfigure keyboard-configuration` applies too. The file is read, not run, and a value with anything but `a-z 0-9 _ , -` in it leaves sway's default.
34. **The kiosk's Chrome opens no `file://` pages, and no DevTools** (December 2026). With a keyboard at the tablet, a `file://` page could show what is on the disk; it opened in the VM. Chrome's policy (Decision 16) now lists `file://*` in `URLBlocklist`, so such a page fails with `ERR_BLOCKED_BY_ADMINISTRATOR`. DevTools need nothing: Chrome 159 already answers F12, Ctrl+Shift+I and Ctrl+Shift+J in the kiosk with "DevTools not allowed on this page", on any page, with only `TranslateEnabled` set. `DeveloperToolsAvailability: 2`, the policy for it, was tried and left out: Chrome then still answers on 127.0.0.1:9222 but lists no page there (`/json/list` is empty), so the agent can't drive the kiosk ("no page target") and the VM test failed. The VM test checks all three: the agent still drives the page, a `file://` address is refused, and those keys open no DevTools window (it would be a `devtools://` target). The policy is a system file, so tablets installed before this get it with the next agent update.
35. **No user is in the `input` group** (December 2026). The `kiosk` and `panelkeeper` users were, which let sway, Chrome and the agent read every input device directly, keystrokes included. sway doesn't need it: its logind session (`PAMName=login` in the kiosk unit) hands it the seat's devices, and remote touch goes through Chrome's DevTools. The agent does read the touchscreen itself (Wake on touch, Decision 17), so a udev rule in `90-panelkeeper.rules` makes touchscreen event nodes `root:panelkeeper`, mode 640: those udev marks `ID_INPUT_TOUCHSCREEN`, and those with "touch" in their name that aren't keyboards, since `touch.ts` takes those too. Read only, because writing to an evdev node injects events. The updater now also runs `udevadm trigger` for input devices after a rule changes, so a changed rule applies to the touchscreen at once, before the agent restarts. That starts with the update after the one that brings it: an update is installed by the updater already on the tablet, which only reloaded the rules, so the touchscreen keeps `root:input` until the restart below (seen on the tested tablet). The VM test gives the VM a touchscreen (`virtio-multitouch-pci`) and checks that neither user is in `input`, that the agent opens the touchscreen, and that sway has it.
    Tablets installed before this keep their users in `input`, because updates don't change users; the agent's unit no longer adds it, but `/etc/group` still does. To take them out: `sudo gpasswd -d kiosk input && sudo gpasswd -d panelkeeper input`, after the update that brings the rule, then restart the tablet.
36. **`PK_SSH` decides who may log in over SSH** (December 2026): `on` (the default, as before), `lan` or `off`. Before, a tablet took logins with the admin key from any network that reached it. `build.sh` puts the mode in the payload, and `setup-target.sh` applies it. `lan` installs `sshd-lan.conf` as `/etc/ssh/sshd_config.d/10-panelkeeper-lan.conf`: `Match Address` with every address except the private ranges (10/8, 172.16/12, 192.168/16, 169.254/16, 127/8, `::1`, `fc00::/7`, `fe80::/10`) gets `DenyUsers *`. That is sshd's own setting rather than a firewall, so nothing else on the tablet changes; sshd still answers, but refuses the login. 100.64/10 (CGNAT, and Tailscale) isn't private here, so a tablet reached over Tailscale needs `on`. A `Match` block in an included file ends with that file, so the rest of `sshd_config` still applies (checked with OpenSSH 9.6's `sshd -T`). `off` disables and masks `ssh.service` and `ssh.socket` rather than leaving the server out, so it can be turned back on: with `linux.execAsRoot`, `system.exec` can run `systemctl unmask ssh.socket && systemctl start ssh.socket`. Otherwise a tablet that goes wrong can only be fixed by reinstalling, since the console has no known password. The admin key is still asked for with `off`, for when SSH is turned back on. It is an install setting only: updates don't touch it, and to change it later, edit or remove the file (or unmask sshd) by hand. The VM test installs with `lan`: it still logs in from 10.0.2.2, and `sshd -T` must refuse a public address and accept a private one.
37. **SATA and PCIe link power saving are off unless turned on** (December 2026). `power.py` turned on PCIe ASPM (`powersave`) and SATA link power management (`med_power_with_dipm`) on every tablet. Some hardware gets disk or Wi-Fi errors with them, and they save little on a wall tablet, which is on mains. They now default to off; `{"sata": true, "pcie": true}` in `/etc/panelkeeper-power.json` turns them on, as before. "Only on battery" was the other choice, but it needs a udev rule for the charger and a re-run on every change, for tablets that are hardly ever on battery. Tablets that had them get them undone with the update that brings this: the updater restarts `panelkeeper-power` when `power.py` changes, which puts back the values from before and applies the new defaults (Decision 20).
