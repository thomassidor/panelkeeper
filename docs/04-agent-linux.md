# 04 — Linux agent and USB installer

Tested on: Dell Venue 11 Pro 7130 vPro (x86-64), called the tested tablet below. Should work on any x86-64 tablet or mini-PC with a touchscreen; [hardware.md](hardware.md) lists tested hardware and known limits.

How to make a stick (the tablet tool, 03-controller.md Decision 41, runs `build.sh` with the Ubuntu ISO pinned in `ubuntu-iso.sha256`, or you do), the `.env` settings and how to run the VM test: [installer-linux/README.md](../installer-linux/README.md). This doc says how it works.

## Part A — USB installer (`installer-linux/`)

The stick is a stock **Ubuntu Server 24.04 LTS** ISO with Ubuntu autoinstall (Subiquity, NoCloud datasource) config added. You boot the tablet from it, confirm the wipe with one long touch, and walk away; afterwards it shows the kiosk and is online in the controller.

### Mechanism
 `installer-linux/build.sh` reads `installer-linux/.env` and renders `autoinstall.yaml` from `autoinstall.yaml.tmpl`. It refuses a missing value and the example's setup code and SSH key (the example's Wi-Fi and controller address look like real ones), needs no SSH key with `PK_SSH=off`, never echoes secrets, and refuses an `http://` `PK_CONTROLLER_URL` (the tablet would send its setup code and credentials unencrypted) unless `--insecure` is given, as `test-vm.sh` does for its test controller, and the tablet tool for a controller with such an address.

Two ways to deliver it:
- **A. Remastered ISO (the default):** `build.sh --iso <ubuntu ISO>` uses `xorriso` (no root) to write `panelkeeper-installer.iso`, with `autoinstall.yaml` at the ISO root and the GRUB entry set to `autoinstall` with a short timeout.
- **B. Second partition:** `build.sh --cidata` writes `out/cidata/` (`user-data`, `meta-data` and the `panelkeeper/` payload with the 64 MB agent tarball), to copy onto a FAT partition of at least 128 MB labelled `CIDATA` next to the stock ISO. A fallback if remastering fails.

### What autoinstall does
1. **Network.** Wi-Fi from the `PK_WIFI_…` settings (optional, all three or none) and Ethernet by DHCP. Before it offers to erase anything, the installer gets online itself and must reach `archive.ubuntu.com` on port 80 within 90 seconds (Decision 15); later it also needs `dl.google.com` for Chrome. A machine with no Wi-Fi card gets no Wi-Fi config (Decision 3).
2. **Storage.** The whole internal disk, ext4, no LVM: **the internal disk is erased.** The installer asks first (Decision 13). If it can't install (no internet, no internal disk), it shows why and powers off after at most 5 minutes, with nothing erased.
3. **Identity and SSH.** `PK_ADMIN_USER` logs in over SSH with a key only; the console password is random and printed nowhere (recovery = reinstall). `PK_SSH` limits SSH to private addresses or turns it off (Decision 36).
4. **Packages.** `sway ffmpeg i965-va-driver intel-media-va-driver iw wpasupplicant polkitd unattended-upgrades curl`. Google Chrome stable, with `fonts-noto-color-emoji`, comes from Google's apt repo (Decision 1); Node.js comes in the agent tarball (Decision 2).
5. **`late-commands`** copy the payload to `/opt/panelkeeper/install` (mode 700, removed afterwards, also on failure) and run `setup-target.sh` in the new system. It creates the users, installs Chrome, unpacks the agent to `/opt/panelkeeper/releases/<version>` with a `current` symlink, copies the tarball's `rootfs/` system files into place, writes `/etc/panelkeeper/bootstrap.json` `{controllerUrl, enrollmentToken, name}` (mode 600), and enables the units in Part B.
6. **Power and updates.** Sleep is off (`systemd-logind` ignores the lid and keys; sleep targets masked); `panelkeeper-power.service` saves power (Decision 20). Unattended-upgrades installs security and Chrome updates nightly and reboots at 03:30 when one needs it (Decision 9). The installer then powers off (Decision 4).

### Testing
`installer-linux/test-vm.sh` must pass, as a full run, before a changed installer goes on a real tablet, and before a release is published (`.github/workflows/vm-install.yml`), so that whoever uses a released installer unchanged needn't run it. It boots the built ISO in QEMU (UEFI, virtio disk, a touchscreen, user-mode networking, no Wi-Fi) against a demo controller (Decision 10), confirms the wipe, and checks that the VM enrols and comes online within 20 minutes, and then loads the controller's `/welcome` page. It then checks the hardening of Decisions 34–36, and turns the screen to 90: the kiosk must come back once, in portrait. `--cancel` checks that nobody confirming leaves the disk untouched, `--no-ssh` installs without an SSH key, as the tablet tool does by default, `--wifi` installs over simulated Wi-Fi (Decision 15), and `--update` then sends a good update, two broken ones and a power cut that must undo themselves, and one while the VM is off. `--saved` (reuse the last installed system) and `--keep` (leave the VM running) are for working on what follows the install; a `--saved` run isn't the test.

## Part B — Kiosk stack

```
systemd
 ├── panelkeeper-kiosk.service   → /opt/panelkeeper/bin/kiosk → sway (generated config) → kiosk-session → google-chrome-stable --kiosk …
 │                                  user `kiosk` on tty1, restarts when Chrome exits
 ├── panelkeeper-agent.service   → /opt/panelkeeper/current/node /opt/panelkeeper/current/agent.mjs   (user `panelkeeper`, groups video, render)
 ├── panelkeeper-power.service   → /opt/panelkeeper/lib/power.py at boot (root, Decision 20)
 ├── panelkeeper-update.path     → panelkeeper-update.service → /opt/panelkeeper/lib/update.py (root, Decision 18)
 └── panelkeeper-update-recover.service → update.py recover at boot, before the agent
```
- Chrome's flags are in `kiosk-session`: kiosk mode on Wayland, DevTools on 127.0.0.1:9222 only, zoom from `PK_ZOOM`, autoplay allowed, no pinch zoom or swipe navigation, and no first-run, crash or update prompts.
- Chrome starts on the agent's status page on `127.0.0.1:8471` (the panel's name and address, "Connecting to the controller…") and goes to the configured URL once config arrives. When the controller turns the panel away (close code 4003 or 4010, `02-protocol.md` §1), the status page comes back until it is accepted.
- Rotation: config `linux.rotation` (`normal|90|180|270`, clockwise) is set in sway's config when the kiosk starts, and the touchscreen turns with it (Decision 24). The accelerometer isn't used.

## Part C — Agent (`agent-linux/`)

Node.js 24 LTS, TypeScript. The protocol half (enrollment, WebSocket, backoff, message routing, applying config) is `packages/agent-core`; `agent-linux` is the driver that does the work on the tablet.

### Modules
| Module | Responsibility | Implementation |
|---|---|---|
| `driver` | Ties the parts below to agent-core; applies config (Decision 31) | |
| `persist` | Credentials and the last config (`/var/lib/panelkeeper/config.json`) | |
| `display` | Brightness and power | `/sys/class/backlight/*/brightness`; off = backlight 0 (plus `bl_power` 4 for `offMode: off`) and a black overlay (Decision 6) |
| `kiosk` | Navigate, reload, clear cache, detect load errors, touch | Chrome DevTools Protocol over `ws` (`cdp.ts`, a small client) |
| `screencast` | Screenshots and screen streams | CDP `Page.startScreencast` (JPEG), Decision 5 |
| `camera` | Snapshots and streams | One ffmpeg per open camera, one more per viewer (Decisions 21, 27); finds capture nodes in `/sys/class/video4linux` (`index` 0) |
| `encoder` | Finds a hardware H.264 encoder that works | ffmpeg with VAAPI on `/dev/dri/renderD*` (Decision 21) |
| `detection` | Watches a camera for people (`camera.detect`) | `packages/detect` (Decision 23) |
| `touch` | Reads the touchscreen | A `cat` of the evdev node (Decision 17) |
| `light` | The ambient light sensor, if the kernel has a driver for it | sysfs (`/sys/bus/iio`) |
| `telemetry` | Battery, temperatures, Wi-Fi (`iw dev`), uptime, memory, disk | sysfs |
| `update` | OTA per protocol §7: downloads, and asks the updater to install | `update.py` (Decision 18) |
| `exec` | `system.exec` | `execFile` with timeout, no shell, gated by config; as root through `sudo` and `systemd-run` (Decision 29) |
| `localui` | Status and error pages on 127.0.0.1:8471 | Decisions 28, 30 |

### Wake on touch
The agent reads the touchscreen all the time (Decision 17). Every touch updates `lastInteractionAt` and sends `event touch` (at most one per 10 s). When the screen is off and config `display.wakeOnTouch` is true, a touch turns it on.

### Updates
The root updater installs what the agent downloads, and keeps it only if the new agent comes online (Decision 18).

```mermaid
flowchart TD
  A[Agent downloads the package to /var/lib/panelkeeper<br>and writes a request] --> P[panelkeeper-update.path sees it]
  P --> U[update.py: size, space and signature checks]
  U -- refused --> F[Old version reports agent.updateFailed]
  U -- ok --> S[Unpack release, install system files,<br>switch current, restart agent<br>and the kiosk if a system file changed]
  S --> C{New agent accepted within 60 s,<br>kiosk still up after 10 s?}
  C -- yes --> K[Keep it, delete releases older than the previous one]
  C -- no --> R[Put back every file and the old version] --> F
  S -. power cut .-> B[At next boot, update-recover<br>puts back the old version before the agent starts]
  B --> F
```

### Permissions and battery
`panelkeeper` is in `video` (the backlight, through a udev rule) and `render` (the video encoder), not in `input` (Decision 35). Polkit lets it reboot and restart the kiosk. `system.exec` runs as `panelkeeper`, or as root with `linux.execAsRoot` and a sudoers entry the owner adds by hand (Decisions 7 and 29). Where sysfs has `charge_control_end_threshold`, the agent writes `linux.chargeLimit` (default 80) to it (Decision 8).

### Tests
Unit tests use sysfs in a temp dir and a mocked CDP. The VM test (Part A) covers the whole path; the VM has no backlight or camera, so the agent must not report those capabilities.

### Decisions

1. **Google Chrome stable from Google's apt repo**, not the Chromium snap (its confinement fights
   a compositor run as a system service and a profile outside `~/snap`) or Debian's Chromium
   (apt pinning against a foreign release, slow security fixes). Google's repo is in
   unattended-upgrades, so Chrome stays patched. The profile is `/var/lib/panelkeeper-kiosk/chrome`,
   the `kiosk` user's home (Chrome ≥136 allows remote debugging only with a non-default profile).
2. **Node is bundled with the agent**, so an agent update updates Node too. The tarball holds
   the official Node 24 linux-x64 binary, `agent.mjs` (bundled by esbuild), `VERSION`, `rootfs/`
   (Decision 18), and `node_modules/` with ONNX Runtime, which esbuild can't bundle, plus `model/`
   (Decision 23). The Node release and its SHA-256 are pinned
   in `agent-linux/scripts/node-pin.ts`, so two builds of a commit bundle the same Node;
   `pnpm --filter @panelkeeper/agent-linux update-node` moves the pin (Dependabot can't: the
   binary isn't a package).
3. **Wi-Fi: only the WPA PSK is written.** `build.sh` derives the 256-bit PSK from SSID and
   passphrase (PBKDF2, as `wpa_passphrase` does) and puts that into netplan, so the passphrase
   itself never reaches the ISO or the tablet. netplan needs the Wi-Fi interface by name, and
   fails when it doesn't exist, so an early-command rewrites `/autoinstall.yaml` (Subiquity
   re-reads it) with the detected name, or drops the entry when there is no Wi-Fi card.
4. **The installer powers off when done** (`shutdown: poweroff`) instead of rebooting, so a stick
   left in can't start the install, and the wipe, again.
5. **Screenshots and screen streams use `Page.startScreencast`**, not `Page.captureScreenshot`,
   which scales by resizing the page on the real display, so the screen flickers. A screencast
   sends a frame at once and then only when the page changes, so a stream repeats the last frame
   every second, and a screenshot is the first frame of a short screencast.
6. **Screen off = backlight off plus a black overlay.** The agent injects a full-screen black
   element into the page while the screen is off. It swallows the touch that wakes the screen (so
   the wake-up tap doesn't press a button on the dashboard) and makes the screen black where there
   is no backlight control (VMs, some panels). The output isn't turned off (`swaymsg output …
   power off`): the wake-up touch might not arrive then.
7. **Sudo.** The admin user logs in with an SSH key only and has no known password, so it gets
   passwordless sudo (`/etc/sudoers.d/90-panelkeeper-admin`); the SSH key is the credential.
   The `panelkeeper` user gets no sudo by default: `linux.execAsRoot` uses `sudo -n` (with
   `systemd-run`, Decision 29), and reports `forbidden` until the owner adds
   `/etc/sudoers.d/panelkeeper-exec` by hand. Rebooting and restarting the kiosk go through
   polkit rules for that user only.
8. **The Dell Venue 11 Pro's charge limit is in its BIOS** (Dell's "Custom" charge mode), which doesn't
   expose `charge_control_end_threshold`. The agent writes the threshold where sysfs has it and
   otherwise does nothing; `battery.health` is what the battery's driver says (such as `good`), or else
   the wear, as in `82% of design capacity`.
9. **Unattended-upgrades reboots at 03:30**, inside the default `updates.osWindow`, fixed in
   `/etc/apt/apt.conf.d/52panelkeeper-unattended-upgrades`. The agent runs unprivileged and can't
   rewrite apt's config, so it doesn't apply a different `osWindow`.
10. **The VM test runs the demo controller directly**, not in Docker, with the Node binary that
    ships in the tarball; the VM reaches it as `10.0.2.2` (QEMU user-mode networking). Docker
    Desktop's ports aren't reachable from a VM inside WSL without extra setup.
11. **Rotation and zoom restart the kiosk.** The agent writes them to
    `/var/lib/panelkeeper/kiosk.env` and restarts `panelkeeper-kiosk.service` (allowed by
    polkit) when they change; the launcher applies them with sway's `output * transform`
    (Decision 24) and Chrome's `--force-device-scale-factor`.
12. **`agent.update` is reported as a capability only where the updater is installed** (Decision 18).
13. **The installer asks before it erases the disk**, so a stick booted by accident erases
    nothing. `confirm-wipe.py` (run by the early-command, after `network-up.py`) shows the disk and waits for a finger on the touchscreen, or any key or mouse button (never the power
    button), held for 3 seconds, so a stray touch doesn't count. It reads `/dev/input/event*`
    directly, so a touch-only tablet can answer, and picks up a keyboard plugged in while it
    waits. No confirmation within 10 minutes, or the script failing, powers off before Subiquity
    touches a disk. GRUB starts by itself after 5 seconds: a tablet without a keyboard can't choose.
    The disk is the largest one that is not the install media, not removable, not on USB
    (`/usb` in its device path: USB hard disks often say they aren't removable) and not an SD card
    (`device/type` reads `SD`; the kernel never marks an MMC disk removable). Once confirmed, it
    is pinned in `/autoinstall.yaml` (`storage.layout.match.path`), so Subiquity erases the disk
    that was shown. Without such a disk it says so and powers off.
14. **The image leaves out the NVIDIA drivers** (`/pool/restricted/*nvidia*`), which nothing
    installed depends on, so it fits a 4 GB stick (3.4 GB instead of 4.1); `build.sh` warns past
    3.8 GB. The VM test boots the image as a USB stick, as tablets do.
15. **The installer gets online itself before it offers to erase anything** (`network-up.py`,
    the first thing the early-command runs), because Subiquity can't get online over Wi-Fi in an
    unattended install and would erase the disk and then fail: the live system has no
    `wpa_supplicant`, and Subiquity connects before it has installed it. The script installs
    `wpa_supplicant` from the stick, connects, and wraps `netplan apply` so that Subiquity's own
    attempt waits for a default route. If the Ubuntu package server can't be reached,
    `confirm-wipe.py` shows why (wrong password, network not found, no address, no internet) and
    powers off with nothing erased.
16. **Google Translate is off**, through a Chrome policy
    (`/etc/opt/chrome/policies/managed/panelkeeper.json`); the `TranslateUI` flag no longer works.
    The same policy blocks `file://` (Decision 34).
17. **A `cat` process reads the touchscreen.** Reading the evdev node from Node blocks one of
    libuv's four file threads until somebody touches the screen, and can't be interrupted: the
    agent couldn't stop, and enough blocked threads stall its DNS lookups.
18. **Updates are installed by a small root service, not by the agent** (the diagram under
    Updates). The agent is unprivileged and can't write `/opt/panelkeeper` or `/etc`.
    `update.py` is Python with only what Ubuntu installs (`python3`, `openssl`), so no update to
    the agent or its Node can break the thing that undoes updates. It:
    - copies the package out of the agent's reach and checks its signature against
      `/opt/panelkeeper/update-key.pem`. The key comes with the installer, not from enrollment,
      so neither the agent nor the controller can make a tablet run anything unsigned. The build
      writes it into the tarball's `rootfs/` from the owner's signing key (`pnpm signing-key`).
      A release without it would lock the tablet out of updates, so `release:linux` refuses a
      tarball with another key, and the updater refuses a `rootfs/` without one;
    - refuses a package over 1 GB, a version already installed, an update whose own updater
      doesn't start, and any update when `/opt/panelkeeper` has less than 600 MB free;
    - replaces the system files too (`installer-linux/rootfs` is in the package), so Chrome
      policies, systemd units and kiosk scripts update the same way; files a release no longer
      has are removed. It doesn't install Ubuntu packages;
    - after the switch, waits up to 60 seconds for the new agent to be accepted, and checks the
      kiosk is still up, without another restart, 10 seconds after. If not, it restores every
      file and the old version, and starts again the units the release dropped (`trial.json`
      lists them).

    The release before the current one is kept on disk; older ones are deleted.
19. **Versions are `<base>-<commit>`**, e.g. `0.3.0-ba3c5ad` (`agent-linux/src/version.ts` has the
    base), so every build has its own version without a manual bump. `pnpm release:linux`
    refuses uncommitted changes unless given `--allow-dirty`, which builds
    `<base>-<commit>-dirty-<YYYYMMDDHHMMSS>` (UTC), so two such builds still differ.
    `pnpm update:tablets` always passes `--allow-dirty` and writes
    `agent-linux/dist/update.pkupdate`.
20. **Power saving is a short root script, not TLP or `powertop --auto-tune`.**
    Those tools also let the touchscreen and other devices sleep, which can break them.
    `power.py` runs at each boot and only touches the CPU (`powersave` governor, most efficient
    energy setting), Wi-Fi power saving, SATA and PCIe link power saving (off unless turned on,
    Decision 37; never SATA's `min_power`, which can lose data), the sound hardware, and
    autosuspend for USB cameras. Brightness is never touched. Turbo stays on: without it the CPU takes longer over the same
    work. `/etc/panelkeeper-power.json`, which updates leave alone, turns a part on or off (`cpu`,
    `noTurbo`, `wifi`, `sata`, `pcie`, `audio`, `cameras`), e.g. `{"wifi": false, "noTurbo": true}`;
    then `sudo systemctl restart panelkeeper-power`. Stopping the service puts back the values
    from before, so undoing an update undoes the power saving too; the updater restarts it when
    `power.py` changes. `journalctl -u panelkeeper-power` shows what it changed.
21. **Video is encoded on the graphics chip, by ffmpeg with VAAPI** (`i965-va-driver`, or
    `intel-media-va-driver` for newer Intel chips). Before it connects (the hello must come first,
    within 5 seconds), the agent encodes a few pictures as a test and reports `camera.h264` only
    if that works; otherwise the controller encodes, the log says why (`video encoder: no (…)`),
    and it tries again at each connect. Updates don't install packages, so a tablet without the
    driver needs `sudo apt install i965-va-driver`. Only one process can have a camera open, so
    one ffmpeg reads it (`-f v4l2 -input_format mjpeg … -c:v copy`, 1280×720, split on JPEG
    SOI/EOI markers), and each viewer has another to make JPEGs or H.264.
22. **Cameras are called "Front camera" and "Rear camera"** where that can be told: from the firmware's `physical_location/panel` on the camera's USB device, else from its name ("rear", "back" or "world" means rear; "front" or "user" front). With a rear camera and one other, the other is the front one. Otherwise the label is the name up to its colon, with spaces for underscores, because UVC names repeat themselves and V4L2 cuts them at 31 characters (`Integrated_Webcam_8M: Rear Inte`). Equal labels get a number.
23. **People are looked for on the tablet**, with the controller's code (`packages/detect`, ONNX Runtime with YOLOX-Nano, `03-controller.md` Decision 24): two pictures a second, 640 wide, from the shared camera, one thread, about 16 ms a picture on a desktop. The agent reports `camera.detect` when the model loads, and watches the camera that `detection.cameraId` names unless `where` is "controller". It wakes the screen through agent-core, as a command would, so the state stays right. ONNX Runtime's Linux x64 files (47 MB) and the model come in the tarball (Decision 2).
24. **Rotation is set in sway's config at start, and sway turns the touchscreen with it.** The
    launcher (`/opt/panelkeeper/bin/kiosk`) writes a fresh config with `kiosk-config` each time
    the kiosk starts: `output * transform` from `PK_ROTATION`, and `input type:touch
    map_to_output <panel>` (the built-in eDP/LVDS/DSI panel from `/sys/class/drm`, else the first
    connected screen), so touches turn with the picture. Rotation `N` turns the
    picture `N` degrees clockwise, like Android's `android.rotation` (`05-agent-android.md`), and
    so does sway's `output transform`, so `kiosk-config` passes the value through (raw wlroots
    transforms, as `wlr-randr` sets them, go the other way). Checked on the tested tablet at 180, and at 90 in
    the VM test.
25. **Connecting to Chrome's DevTools times out at every step** (5 s for the target list and for
    the WebSocket handshake), because a starting Chrome can take the handshake and never answer.
    A failed attempt is retried 2 s later.
26. **The kiosk runs under sway, not cage**: cage 0.1.5, Ubuntu 24.04's, crashes when an output
    setting changes at runtime and can't set a rotation at start, while sway reads both from its
    config (Decision 24). The generated config keeps it a kiosk: no bar, no borders, no key
    bindings (so no way out of Chrome), no Xwayland, and the pointer hidden after 1 s. When
    Chrome exits, `kiosk-session` runs `swaymsg exit` so systemd restarts the whole kiosk. VT
    switching (Ctrl+Alt+F2) still works. A tablet installed with cage needs `sudo apt install
    sway` before the update that switches; without it the update undoes itself.
27. **A camera's picture is turned in each viewer's ffmpeg** (`cameras.<id>.rotation`), by a filter ahead of the scaling (`transpose=clock`, `hflip,vflip`, `transpose=cclock`), so `maxWidth` is the width of the turned picture; the camera's own ffmpeg copies its JPEGs untouched. A running stream keeps the rotation it started with (the device page restarts its picture when it changes); person detection restarts at once, because it needs people upright. The cameras don't follow the screen's rotation (`02-protocol.md` Decision 16).
28. **The local pages follow `docs/design.md` §6.** The start page (`localui.ts`) has the night colours, the mark (pulsing while it connects, unlit when something is wrong) and the panel's name large. When the page doesn't load, the kiosk shows the local `/error` page instead of Chrome's own: why, in plain words (the same list as the Android app's), when it tries again, and a *Try now* button that calls the `pkRetry` DevTools binding. `kiosk.error` still carries Chrome's message, and the error page's load doesn't count as the page loading. After a crash Chrome's own page stays.
29. **Root commands run in a unit of their own, through `systemd-run`.** With
    `linux.execAsRoot`, `system.exec` runs `sudo -n /usr/bin/systemd-run --wait --pipe --quiet
    --collect --property=RuntimeMaxSec=<timeout> -- <argv>`, still without a shell. A child of
    the agent would inherit its sandbox (`ProtectSystem=full` makes `/usr` and `/etc` read-only
    even for root), so `sudo apt install …` would fail. systemd runs it outside the sandbox,
    passes back its output and exit code, and stops it at the timeout, which killing `sudo`
    wouldn't. The sudoers entry has to allow `systemd-run`: `panelkeeper ALL=(root) NOPASSWD:
    /usr/bin/systemd-run` (`sudo visudo -f /etc/sudoers.d/panelkeeper-exec`). That is root for any command, which is what `execAsRoot`
    means; only the admin can turn it on (`03-controller.md` Decision 26). To narrow it, match
    the `systemd-run` command line with sudoers wildcards.
30. **The touch reporter lives in an isolated world.** `pkTouch` is bound only in a DevTools world named `panelkeeper`, where the tap listener runs (`Page.addScriptToEvaluateOnNewDocument` with `worldName`). That world shares the page's DOM and events but not its globals, so a dashboard can't fake touches to keep the screen awake or tell Homey someone is there. `pkRetry` stays in the page's world for the error page's button, and counts only while that page shows. The local page on 127.0.0.1:8471 answers only requests addressed to `127.0.0.1` or `localhost`, so a site that points its own name at 127.0.0.1 can't read `/status`.
31. **A config is applied part by part.** The kiosk, the charge limit, `kiosk.env` and person detection are each tried even when one before them failed, and `config.applied` names what failed. The charge limit is compared with the one last set, not with the previous config's, so a failure is tried again with the next config. An `agent.updateFailed` that couldn't be sent, because the agent was offline, is sent on the next connect.
32. **The agent's unit is hardened where it costs nothing**: the `Protect…`, `Restrict…` and other sandbox settings in `panelkeeper-agent.service`, with `AF_NETLINK` allowed for `iw`. Left out, each for a reason: `NoNewPrivileges` (`execAsRoot` runs sudo, Decision 29; with `User=`, systemd 255 doesn't imply it for the others), `ProtectKernelTunables` (the agent writes the backlight and charge limit in /sys), `PrivateDevices` (cameras, graphics chip, touch), `MemoryDenyWriteExecute` (Node's JIT) and a `UMask` (the kiosk user reads `kiosk.env`). Since another user writes `kiosk.env`, the kiosk launcher reads it rather than running it, and takes only `PK_ROTATION` (normal, 90, 180, 270) and `PK_ZOOM` (a decimal number).
33. **The kiosk types with the installed keyboard layout.** `kiosk-config` writes `input type:keyboard xkb_layout` (and `xkb_variant`) from `XKBLAYOUT` and `XKBVARIANT` in `/etc/default/keyboard`, which the installer writes from `PK_KEYBOARD`, so a layout changed later with `dpkg-reconfigure keyboard-configuration` applies too. The file is read, not run, and a value with anything but `a-z 0-9 _ , -` in it leaves sway's default (`us`).
34. **The kiosk's Chrome opens no `file://` pages, and no DevTools.** With a keyboard at the tablet, a `file://` page could show what is on the disk, so Chrome's policy (Decision 16) lists `file://*` in `URLBlocklist`. DevTools need nothing: Chrome already refuses F12, Ctrl+Shift+I and Ctrl+Shift+J in the kiosk. The policy `DeveloperToolsAvailability: 2` is left out because Chrome then lists no page on 127.0.0.1:9222, so the agent couldn't drive the kiosk. The VM test checks all three: the agent drives the page, a `file://` address is refused, and those keys open no `devtools://` target.
35. **No user is in the `input` group**, which would let sway, Chrome and the agent read every input device, keystrokes included. sway gets the seat's devices from its logind session (`PAMName=login` in the kiosk unit); remote touch goes through DevTools. For the agent (Decision 17), a udev rule in `90-panelkeeper.rules` makes touchscreen event nodes `root:panelkeeper`, mode 640 (writing would inject events): those marked `ID_INPUT_TOUCHSCREEN`, and non-keyboards with "touch" in their name, as `touch.ts` takes those too. The updater runs `udevadm trigger` for input devices when a rule changes. Updates don't change users; CHANGELOG.md says how to take an older tablet's users out of `input`.
36. **`PK_SSH` decides who may log in over SSH**: `on` (the default), `lan` or `off`, applied by `setup-target.sh`. `lan` installs `sshd-lan.conf` as `/etc/ssh/sshd_config.d/10-panelkeeper-lan.conf`: a `Match Address` for every address outside the private ranges gets `DenyUsers *`. sshd's own setting, unlike a firewall, changes nothing else on the tablet, and a `Match` block in an included file ends with that file. 100.64/10 (CGNAT, Tailscale) isn't private here, so a tablet reached over Tailscale needs `on`. `off` masks `ssh.service` and `ssh.socket` rather than leaving the server out, so it can come back: with `linux.execAsRoot`, `system.exec` can run `systemctl unmask ssh.service ssh.socket` and then `systemctl enable --now ssh.socket` (the socket doesn't start while its service is masked); otherwise only a reinstall helps, since the console has no known password. The admin key is still asked for with `off`. Updates don't change the setting.
37. **SATA and PCIe link power saving are off unless turned on.** PCIe ASPM (`powersave`) and SATA link power management (`med_power_with_dipm`) give some hardware disk or Wi-Fi errors, and save little on a tablet that is on mains. `{"sata": true, "pcie": true}` in `/etc/panelkeeper-power.json` turns them on. "Only on battery" would need a udev rule for the charger, for tablets hardly ever on battery.
38. **Hardware can turn up after the agent started**, because its driver loads late or it is on USB. Every reading of the battery, network and system values (`telemetryIntervalS`, 5 minutes by default) looks for a battery if there is none, and for touchscreens nobody reads, which also starts a touch reader again that stopped. Cameras are read again at every connect, as `hello` lists them. One that wasn't there at the last connect makes the agent connect again, a second's absence; one that went away waits for the next connect, so a loose plug doesn't keep the agent reconnecting. The backlight is only looked for at start: it is part of the graphics driver, without which there is no kiosk.
