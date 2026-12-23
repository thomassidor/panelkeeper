# 01 — Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/architecture-dark.svg">
  <img src="images/architecture.svg" alt="The admin page, the Homey app and your scripts talk to the controller over HTTPS. The controller runs in Docker on your network. Linux and Android tablets each open a WebSocket to the controller.">
</picture>

## Goals

1. Plug-and-forget setup: a USB stick (Linux) or a QR code (Android) takes a factory-fresh tablet to "online and managed" with no further hands-on steps.
2. Remote control of each tablet: kiosk URL, brightness, screen on/off, screenshots and live screen with remote touch, camera pictures and live video, person detection, reboot.
3. Over-the-air updates of the agents and their configuration.
4. One integration point for Homey: the controller.
5. A small, understandable, fully owned stack. No cloud services, no MDM vendor.

## Not in scope

- More than one user or household per controller.
- iOS.
- Audio and text-to-speech ([issue #22](https://github.com/thomassidor/panelkeeper/issues/22)).

## Components

### Controller (`controller/`)
One Docker container, usually on a NAS or small home server.
- Accepts WebSocket connections from agents; keeps the device registry and live state.
- Stores each device's **desired config** (declarative) and sends **commands** (imperative).
- Offers a REST + Server-Sent Events API for the Homey app, scripts and the admin UI.
- Relays screen and camera frames to viewers (MJPEG over HTTP, JPEG snapshots, RTSP for Homey).
- Issues enrollment tokens; makes Android provisioning QR codes and Linux installer config.
- Hosts signed agent updates.
- Looks for people in the camera pictures of tablets that can't do it themselves (`packages/detect/`).
- Serves the admin web UI.

### Linux agent (`agent-linux/`, `installer-linux/`)
For x86-64 tablets.
- Ubuntu Server 24.04 LTS, installed unattended via autoinstall.
- Kiosk: `sway` (a Wayland compositor) running Chrome full-screen.
- Agent: a Node.js service under systemd. It drives Chrome through the DevTools Protocol (localhost only), the backlight through sysfs, and cameras through ffmpeg/V4L2.

### Android agent (`agent-android/`)
For Android tablets on stock firmware.
- One APK that is both the **device owner** (Android Enterprise fully managed device) and the kiosk (a full-screen WebView in lock-task mode).
- Provisioned by a QR code in the setup wizard.

### Tablet tool (`tools/tablets/`)
- A Docker image that signs the tablets' software with the installation's own keys and uploads it, or builds a Linux tablet's USB installer (`03-controller.md` Decision 41).

### Homey app (`homey-app/`)
- Pairs with the controller (URL + API token) and adds each tablet as a Homey device.
- Gets live state over SSE; sends commands through the REST API.

### Shared packages (`packages/`)
- `protocol`: the wire protocol's types, JSON Schemas and defaults. `agent-core`: the protocol half of an agent, for the Linux agent and the simulator. `detect`: person detection, for the Linux agent and the controller.

### Simulator (`tools/simulator/`)
- Runs N fake agents that speak the real protocol, with fake state, generated screenshots and a test-pattern camera. Used for development, the demo and CI. Drawing runs in a thread of its own, so that simulated tablets don't hold up a controller in the same process; a computer too slow for the frame rate gives fewer pictures.

[hardware.md](hardware.md) lists the tested tablets and what a tablet needs.

## Config vs. commands

| | Desired config | Commands |
|---|---|---|
| Style | Declarative ("this is how the device should be") | Imperative ("do this now") |
| Examples | kiosk URL, default brightness, night schedule, hidden apps, exec allowed | reload, screenshot, reboot, temporary brightness |
| Persistence | Stored in the controller's database, pushed on every connect; the agent keeps the last copy | Only in the audit log |
| Offline device | Applied when it reconnects | Fails at once with `device_offline` |

A command that changes something config also covers is a temporary override, unless it is sent with `persist: true`, in which case the controller also updates the config. A temporary `kiosk.loadUrl` lasts until the next config is applied. A temporary `display.setBrightness` survives config applies and lasts until the next fade starts, or a config asks for another brightness (`03-controller.md` §6).

## Network

- Tablets may sit on their own IoT network or VLAN; the controller usually runs on the main LAN.
- Tablets need only the controller's HTTPS port, which is the reverse proxy's 443. The container listens on `8470/tcp`, which `deploy/docker-compose.yml` publishes on `127.0.0.1` only, for the proxy, and `deploy/https` not at all. Tablets use `8470` directly only in development, with `PK_ALLOW_INSECURE_HTTP=true`.
- Homey uses the same port, plus the RTSP port (`8554/tcp`) for live video.
- Agents never accept inbound connections. Chrome's DevTools port binds to `127.0.0.1`.
- Don't expose the controller's port or the RTSP port to the internet; use a VPN for access from outside.
- TLS comes from a reverse proxy in front of the container, with a publicly trusted certificate on a name that resolves on the LAN (Decisions 1–3). `deploy/https` includes one (`03-controller.md` Decision 43).

### Decisions

1. **Controller address:** an HTTPS name under a domain you own, such as `https://panelkeeper.home.example.com`. It can be internal-only: resolving only on the home network, with nothing exposed to the internet. The domain is there only to get a certificate devices trust without installing a private CA (Android QR provisioning can't trust one). Plain HTTP is rejected because credentials would cross the tablets' network unencrypted. The name is `PK_PUBLIC_URL`; the reverse proxy forwards it to the container on `8470` and passes WebSocket upgrade headers for `/agent/ws`.
2. **Keeping it LAN-only** with a real domain and certificate:
   - Limit the reverse-proxy rule to the local subnets (the main LAN, the tablets' network, and a VPN subnet if you use one), and deny everything else.
   - If a firewall separates the tablets' network from the controller's host, allow the tablets the HTTPS port and nothing else on that host. Homey also needs the RTSP port (`8554`) for live video if it is on such a network.
   - Tablets resolve the name to the host's LAN address through a local DNS override (in the router or a local DNS server). The name needs no public DNS record.
   - [deploy/README.md](../deploy/README.md) has the steps.
3. **Certificate.**
   - It comes from a public CA. Let's Encrypt with the DNS-01 challenge works for an internal-only name: DNS-01 proves the name through the DNS provider's API, with no public record or open port.
   - A wildcard such as `*.home.example.com` covers the controller and later internal apps, and keeps their names out of public Certificate Transparency logs.
   - The controller doesn't manage certificates; the reverse proxy does, also the one in `deploy/https`.
   - Each tablet stores the controller URL at enrollment, so choose the hostname before enrolling tablets.
4. **Updates built by CI are a fork's business.** Every installation signs its own updates, so this repository can't publish tablet builds. `.github/workflows/tablet-updates.yml` builds and signs them with keys the fork stores as repository secrets (`PK_SIGNING_KEY`, and for Android `PK_ANDROID_KEYSTORE` and `PK_ANDROID_KEYSTORE_PROPERTIES`), by the same `release:linux` and `release:android` a person runs. It runs only when someone starts it (`workflow_dispatch`): a push or a tag never signs anything, and this repository, which has no keys, never runs it unasked. The keys are written to files for the run only. The `.pkupdate` files are the run's artifacts, not a GitHub Release, because the updates are for one installation. A run with throwaway keys tries the workflow without any secrets.

## Security model

- **Enrollment tokens** (shown as *setup codes*) are made in the admin UI and embedded in the USB stick or QR code. They expire after 24 h and are single-use by default (up to 720 h and 100 uses).
- At enrollment the agent exchanges the token for a **device ID + device secret** (32 random bytes). The secret is stored on the device (Linux: `/etc/panelkeeper/device.json`, mode 600; Android: encrypted with an Android Keystore key) and as its SHA-256 in the controller.
- **API tokens** for the Homey app and scripts; the admin UI logs in with a password (scrypt) and a session cookie.
- **Signed updates:** each installation makes its own Ed25519 key (the tablet tool does, or `pnpm signing-key`), kept only where updates are signed. The controller checks every upload against its public half (03-controller.md Decision 20). Linux tablets check again with the public key the installer put in `/opt/panelkeeper/update-key.pem`, and refuse unsigned or mismatched updates. Android tablets rely on Android's own check that an update has the same signing certificate as the installed app.
- `system.exec` (Linux only) is off unless a device's config allows it.
- An audit log keeps who did what, when and with what result: commands, logins, changed settings, and what is added, removed, uploaded or installed. The start of a live view is in it, for the viewer that started it. Left out: snapshots, the end of a live view, and remote-touch moves and lifts. Typed text is logged only as its length.
- **Android System WebView** doesn't update on its own: it normally updates through the Play Store, which a fully managed device without a Google account doesn't use, and provisioning disables non-essential system apps. A factory reset also rolls it back to the version in the firmware. Kiosk pages must render in the tablet's firmware WebView, and the WebView's security fixes stop with the firmware's.
