# 01 — Architecture

## Goals

1. Plug-and-forget setup: a USB stick (Linux) or a QR code (Android) takes a factory-fresh tablet to "online and managed" with no further hands-on steps.
2. Remote control of each tablet: kiosk URL, brightness, screen on/off, screenshot and live screen view, camera snapshot and live stream, reboot.
3. Over-the-air deployment of agent updates and configuration.
4. One integration point for Homey: the controller.
5. Small, understandable, fully owned stack. No cloud services, no MDM vendor.

## Non-goals (v1)

- Multi-user / multi-tenant controller.
- Remote touch input. (It came later; see `02-protocol.md` Decision 17.)
- Audio/TTS, face detection. (Person detection came later; see `03-controller.md` Decision 24.)
- iOS.

## Components

### Controller (`controller/`)
Single Docker container, usually on a NAS or small home server.
- Accepts WebSocket connections from agents; keeps device registry and live state.
- Stores per-device **desired config** (declarative) and sends **commands** (imperative).
- Exposes a REST + Server-Sent Events API for the Homey app and the admin UI.
- Relays screen/camera frames from agents to viewers (MJPEG over HTTP, snapshots as JPEG).
- Issues enrollment tokens; generates Android provisioning QR codes and Linux installer config.
- Hosts agent build artifacts for OTA updates.
- Serves a minimal admin web UI.

### Linux agent (`agent-linux/`, `installer-linux/`)
For x86-64 tablets (tested on a Dell Venue 11 Pro 7130 vPro).
- Ubuntu Server 24.04 LTS, installed unattended via autoinstall.
- Kiosk = `sway` (Wayland compositor, set up as a kiosk) running Chrome full-screen.
- Agent = Node.js service under systemd, controls Chromium via the DevTools Protocol (localhost only), backlight via sysfs, camera via ffmpeg/V4L2.

### Android agent (`agent-android/`)
For Android tablets on stock firmware (tested on a Samsung Galaxy Tab A7 10.4, SM-T500, on stock One UI).
- One APK that is both the **device owner** (Android Enterprise fully-managed device) and the kiosk (full-screen WebView in lock-task mode).
- Provisioned by QR code at the setup wizard.

### Homey app (`homey-app/`)
- Pairs with the controller (URL + API token), lists devices, adds each tablet as a Homey device.
- Uses SSE from the controller for real-time state; sends commands through controller REST.

### Simulator (`tools/simulator/`)
- Spawns N fake agents speaking the real protocol, with fake state, generated screenshots and a fake camera (test pattern). Used for controller and Homey app development and CI.

## Config vs. commands

| | Desired config | Commands |
|---|---|---|
| Style | Declarative ("this is how the device should be") | Imperative ("do this now") |
| Examples | kiosk URL, default brightness, night schedule, hidden apps, exec allowed | reload, screenshot, reboot, temporary brightness |
| Persistence | Stored in controller DB, pushed on every connect, agent persists last-known copy | Not persisted beyond audit log |
| Offline device | Applied when it reconnects | Fails fast with `device_offline` |

A command that changes something also covered by config (e.g. `display.setBrightness`) is a temporary override until the next config apply or schedule tick — unless called with `persist: true`, in which case the controller also updates the config.

## Network

- Tablets may sit on their own IoT network or VLAN. The controller usually runs on a NAS or small home server on the main LAN.
- Tablets need to reach the controller's HTTPS port, which is the reverse proxy's 443. The container listens on `8470/tcp`, which `deploy/docker-compose.yml` publishes on `127.0.0.1` only, for the proxy. Tablets reach `8470` directly only in development, with `PK_ALLOW_INSECURE_HTTP=true`. If a firewall separates their network from the controller's host, allow the HTTPS port and nothing else.
- Homey → controller on the same port, plus the RTSP port (`8554/tcp`) for live video.
- Agents never accept inbound connections. Chromium's DevTools port binds to `127.0.0.1`.
- Never expose the controller's port or the RTSP port to the internet. For access from outside, use a VPN into the home network.
- TLS: a reverse proxy in front of the container provides HTTPS with a publicly trusted certificate on a name that resolves on the LAN (Decisions 1–3). Plain HTTP on the LAN is allowed for development only and must be an explicit setting.

### Decisions

1. **Controller address:** an HTTPS name under a domain you own, such as `https://panelkeeper.home.example.com`. It can be internal-only: resolving only on the home network, with nothing exposed to the internet. The domain exists only to get a certificate devices trust without installing a private CA (Android QR provisioning can't trust one). Plain HTTP was considered and rejected: credentials would cross the tablets' network unencrypted. That name is `PK_PUBLIC_URL`; the reverse proxy forwards it to the container on `8470` and must pass WebSocket upgrade headers for `/agent/ws`.
2. **Keeping it LAN-only** while using a real domain and certificate:
   - Limit the reverse-proxy rule to the local subnets (the main LAN, the tablets' network, and a VPN subnet if you use one), and deny everything else.
   - If a firewall separates the tablets' network from the controller's host, allow the tablets to reach the HTTPS port and nothing else on that host. Homey also needs the RTSP port (`8554`) for live video, if it is on a network that is kept from the host.
   - Tablets should resolve the name to the host's LAN address (a local DNS override in the router or local DNS server) rather than via a public IP.
   - The name needs no public DNS record; the local override is enough.
   - [deploy/README.md](../deploy/README.md) has the steps.
3. **Certificate.**
   - The certificate must come from a public CA. Let's Encrypt with the DNS-01 challenge works for an internal-only name: DNS-01 proves the name through the DNS provider's API, without any public record or open port, so the controller stays LAN-only and still gets a publicly trusted certificate.
   - A wildcard such as `*.home.example.com` covers the controller, later internal apps need no certificate change, and their names stay out of public Certificate Transparency logs.
   - Panelkeeper doesn't manage certificates itself; the reverse proxy (or whatever runs in front of the controller) does.
   - The hostname is fixed at the first enrollment: each tablet stores the controller URL. Choose it before enrolling tablets.
4. **Updates built by CI are a fork's business** (December 2026). Every installation signs its own updates, so this repository can't publish tablet builds. `.github/workflows/tablet-updates.yml` builds and signs them with keys the fork stores as repository secrets (`PK_SIGNING_KEY`, and for Android `PK_ANDROID_KEYSTORE` and `PK_ANDROID_KEYSTORE_PROPERTIES`), by the same `release:linux` and `release:android` a person runs. It runs only when someone starts it (`workflow_dispatch`): a push or a tag never signs anything, and this repository, which has no keys, never runs it unasked. The keys are written to files for the run only. The `.pkupdate` files are the run's artifacts, not a GitHub Release, because the updates are for one installation. A run with throwaway keys tries the workflow without any secrets.

## Security model

- **Enrollment tokens**: single-use, expire after 24 h by default, created in the admin UI. Embedded in the USB stick or QR code.
- On first connect the agent exchanges its enrollment token for a **device ID + device secret** (32 random bytes). The secret is stored on the device (Linux: `/etc/panelkeeper/device.json`, mode 600; Android: encrypted with an Android Keystore key) and hashed (argon2id) in the controller.
- **API tokens** for the Homey app and scripts; admin UI login with a password (argon2id) + session cookie.
- **Artifact signing**: OTA artifacts are signed with an Ed25519 key that each installation makes for itself (`pnpm signing-key`) and that lives only on the machine that builds releases (`secrets/signing.key`). Linux tablets get the public key from the installer (Android ones at enrollment) and refuse unsigned or mismatched artifacts. The controller checks too, at upload (`PK_ARTIFACT_PUBLIC_KEY`). Android APKs are additionally verified by Android's own signature check (same signing certificate required for updates).
- `system.exec` (Linux only) is disabled by default and gated per device.
- All commands are written to an audit log (who, what, when, result).

## Hardware notes and risks

Notes from the tested tablets. [hardware.md](hardware.md) lists tested hardware and known limits.

### Dell Venue 11 Pro 7130 vPro (tested, Linux)
- Core i5-4300Y (Haswell-Y), 8 GB RAM, 256 GB mSATA SSD, UEFI with Secure Boot on, Wi-Fi Intel AC 7260: verified on the tested unit.
- Historical Linux issues (2014–16 reports): Wi-Fi not working on some 7130 units, touchscreen not detected after install on some kernels. Both work on the tested unit with Ubuntu 24.04. **Mitigation:** keep a USB Ethernet adapter as fallback; the installer must work over Ethernet too.
- Camera: may be a UVC device or may not work under Linux at all. Agent must report `camera` capability only if a V4L2 device is detected.
- Battery: if `/sys/class/power_supply/BAT*/charge_control_end_threshold` exists, set it to 60–80 %. Otherwise document that the tablet should be run with battery removed or monitored for swelling.

### Samsung Galaxy Tab A7 10.4, SM-T500 (tested, Android)
- Snapdragon 662, 3 GB RAM, 2000×1200. Launched with Android 10; the tested unit is on Android 12 / One UI 4.1 (API 31), the last major update.
- Samsung no longer ships security updates for it. Acceptable on an isolated IoT network, but it's one more reason the tablet only talks to the controller.
- **WebView risk:** Android System WebView normally updates through the Play Store. On a fully managed device with no Google account (and with non-essential system apps disabled during provisioning) it won't update, and a factory reset rolls it back to the version in the firmware. Check that the kiosk page renders in that WebView. If it doesn't, the options are: let the agent install a newer WebView APK as device owner (via the controller's artifacts), or keep the Play Store enabled for system-app updates only.
- Battery: One UI 4.1 has "Protect battery" (85 % limit) under Battery and device care → Battery → More battery settings. Same manual step as below.

### Android tablets in general
- Stay on stock firmware (no bootloader unlock) for v1. Device owner gives enough control.
- Battery: on Samsung tablets, enable One UI "Protect battery" manually during setup (not controllable via standard DPM APIs without Knox SDK).
- Android shows a green camera indicator while the camera is in use — accepted.
