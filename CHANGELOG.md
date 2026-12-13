# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/); while at 0.x, a minor version may break things.

## [Unreleased]

- The admin page is reorganised: Panels · Updates · Settings, with **Add a panel** on the Panels
  page and a **Get started** checklist; a panel's page has Overview, Settings and Activity tabs,
  and everything that is saved is on Settings.
- A panel's first tab is now an **Overview**: one line that says whether it is all right, banners
  that say what to do, the live screen or a camera in one frame, recent events, the screen's
  brightness schedule, and a health verdict per part. Reboot and the other rare actions are under
  **More**. `GET /devices/:id` adds `recentEvents` and `lastPersonAt`.
- Remote touch on the live screen is off until you turn on **Touch**, so a stray click doesn't press
  anything on the panel.
- A panel's Settings tab reads as one list: a row per setting with the control on the right, a line
  on top saying whether the panel has them, *Saved* beside what you just changed, refused fields
  marked with the reason, the brightness schedule drawn as a day, and remote commands in their own
  section.
- A panel's Activity is one timeline by day, with who did what, filters for changes, the panel's own
  events and problems, older changes on request, and the panel log to copy or download.
- `update:tablets` updates Android tablets too: it builds and installs for every platform with a
  tablet online (`--linux` or `--android` keeps to one), and `release:android` takes `--out`.
- The documentation is checked against the code and brought up to date, with screenshots of the
  admin page, a troubleshooting table in the getting-started guide, and `AGENTS.md` for coding
  agents. The Homey app's settings page names the right place to make a token.
- Homey: the app is ready for the App Store, with new store and driver images in the brand's
  colours (tablets showing a dashboard), a store text within Athom's rules, search tags, and a
  status dot beside the settings page's result.
- Homey: the app is in Dutch, German and Danish as well as English.
- Homey: new Flow cards: *the page loaded*, *no one is seen any more*, *an update failed*, *the
  panel is charging*, *show a page for some minutes*, *clear the cache and reload*, and on Android
  *let people leave the kiosk for some minutes*. A **Needs attention** alarm is on while the page
  fails or after an update failed. A panel renamed in Homey is renamed on the controller.
- Homey: the Panels widget opens a panel's screen switch and brightness with a tap, says since when
  an offline panel is offline, and can show the camera instead of the screen.
- Homey: a **Panels** widget for dashboards shows the panels you pick, each with its status, screen
  and battery, and, if you turn it on, a picture of its screen that refreshes every minute or when
  you tap it.
- Homey: a touch, a person seen or a page that failed still start Flows when Homey's clock is more
  than a minute off the controller's; they were dropped as old.
- A Linux tablet the controller turns away (removed, or its agent too old) shows "Device not
  registered" or "Update required" on its screen until the controller takes it back, as Android
  tablets do; before, it kept showing its page.
- `pnpm demo`'s tablets show made-up dashboards instead of a test pattern (the simulator's new
  `screenPicture` option); the cameras keep the test pattern.

## [0.2.0] - 2026-12-13

The first public release.

### What's in it

- **Controller** (Docker image `ghcr.io/thomassidor/panelkeeper`, amd64 and arm64): an admin page
  for every tablet's state, config, live screen and cameras, with remote touch and keys; a REST
  API with Server-Sent Events for Homey and scripts; live video over RTSP; person detection for
  tablets that can't do it themselves; signed updates for Linux and Android tablets; an audit log.
- **Linux tablets:** a USB installer that turns an x86-64 tablet into a kiosk (Ubuntu Server
  24.04, Google Chrome under sway) and enrolls it, with updates that undo themselves if they fail.
- **Android tablets:** a device-owner kiosk app, set up from a QR code, for Android 11 and newer.
- **Homey app:** tablets as Homey devices (screen, brightness, page, camera, motion), with Flow
  cards.

### Changed from the private versions before it

- **Every installation signs updates with its own key.** `pnpm signing-key` makes it, and the
  controller needs its public half in `PK_ARTIFACT_PUBLIC_KEY`; there is no built-in key any more.
  Linux tablets get the key from the agent tarball they are installed with.
- `deploy:nas` is now `deploy:controller`. It and `update:tablets` read the image and controller
  address from flags or a gitignored `deploy/local.env`.
- New devices get the time zone `UTC` unless `PK_TIMEZONE` says otherwise.
- Logins take turns and slow down after wrong passwords.
- Only the admin can turn on remote commands (`linux.execAllowed`, `linux.execAsRoot`) or send
  `system.exec`; API tokens get 403.
- The controller trusts `X-Forwarded-For` only with `PK_TRUST_PROXY=true`.
- `hash-password` asks for the password at a hidden prompt only.
- The Android version code is the last commit's time in minutes, so new clones build newer apps.
- The Linux installer never erases a removable or USB disk, and erases exactly the disk it showed.
- The controller image keeps ONNX Runtime for its own architecture, so arm64 images detect people.

[0.2.0]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.2.0
