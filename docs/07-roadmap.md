# 07 — Roadmap

Panelkeeper was built in milestones M0–M5; all are done. New work is tracked in [GitHub issues](https://github.com/thomassidor/panelkeeper/issues).

## Milestones

- **M0 — Foundations.** pnpm monorepo with lint, format and test wiring. `packages/protocol` with TypeScript types and JSON Schemas for every message in `02-protocol.md`, tested against the doc's examples. `tools/simulator`: `pnpm sim --count 3 --controller http://localhost:8470 --enroll <token>` spawns fake agents (test-pattern screen and camera, randomised battery, responds to all commands).
- **M1 — Controller core.** Enrollment, WebSocket, device registry, config push, command round-trip, SSE, snapshots, MJPEG fan-out, audit log, API tokens. Admin UI: login, device list, device detail with live screen and controls, enroll page (Linux installer values and Android QR). Docker image and `docker-compose.yml` ([deploy/README.md](../deploy/README.md)).
- **M2 — Linux agent and USB installer.** Agent, kiosk stack and installer per `04-agent-linux.md`. Tested in a QEMU VM, then on a real tablet, which enrols with no keyboard input except the boot-menu key.
- **M3 — Homey app.** Per `06-homey-app.md`: pair a tablet, dim it from a Flow, change its URL, see its screen as a camera image.
- **M4 — Android agent.** Per `05-agent-android.md`: a tablet provisioned by QR code ends up in kiosk mode, online in the controller and in Homey, with brightness, screen, screenshot and camera working.
- **M5 — OTA.** Signed update files, deployments from the admin UI, automatic rollback of a broken Linux release, PackageInstaller updates on Android.
- **After M5.** Remote touch and keys on the kiosk page (`02-protocol.md` Decision 17). Live camera video in Homey over RTSP (`03-controller.md` Decision 23). Person detection from the camera as a Homey motion sensor and trigger, on the controller and on Linux tablets (`03-controller.md` Decision 24).

## Later

- Person detection on Android tablets, with MediaPipe's object detector (`05-agent-android.md` Decision 19). Until then the controller watches their cameras.
- Audio: volume, TTS, chime.
- Linux hardening: a Chrome policy that turns off DevTools and `file://` in the kiosk; an option to turn SSH off or limit it to the LAN.
- Broader hardware support on Linux: AMD video decoding drivers, the console keyboard layout taken from the installer setting, Wi-Fi optional in the installer.
- The Linux OS update window taken from config (`04-agent-linux.md` Decision 9).
- An Android `applicationId` that can be set in Gradle, for forks.
- Translatable Android strings.
- `targetSdk` 37 on Android, which needs the local network permission (`05-agent-android.md` Decision 4).
- A setting for the RTSP server's bind address, or an allowlist of clients.
- postmarketOS or a GSI-based Android build.

### Decisions

1. **M4 and M5 were done with one tablet per platform**: the Dell Venue 11 Pro on Linux and the Samsung Galaxy Tab A7 on Android. Other Android tablets are set up by QR code the same way (`05-agent-android.md`).
