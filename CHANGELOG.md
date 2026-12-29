# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/); while at 0.x, a minor version may break things.

## [Unreleased]

## [0.5.6] - 2026-12-29

- Changed: a panel in Homey no longer has a battery alarm next to its battery level, as Homey allows only
  one of the two. It goes away by itself, also from panels that are paired already. Flows that use Homey's
  own cards for the battery alarm on a panel break: use *The battery dropped below …%* or the new condition
  *The battery is below …%* instead.
- Homey: the brightness from a Flow, the widget or the dim slider always stays within 0 to 100. A Flow can
  use a tag with decimals or a number outside that range; what isn't a number is refused.
- The Homey app's page in the App Store links to its topic on the Homey Community Forum.

## [0.5.5] - 2026-12-25

- **Add a panel** says that a tablet with Android 17 must be set up over USB when the controller is on the
  same network: Android 17 can't download the app from there, and gives up after 10 to 15 minutes without
  a reason. The guides say so too. An Android 17 tablet that is set up works like any other.
- Wherever the QR setup stops, **Add a panel** says how to go on: try again, or finish over USB with the
  same setup code.

## [0.5.4] - 2026-12-25

- Fixed: an Android tablet whose app was killed or crashed could stay on Android's own home screen,
  unlocked, until a reboot. On Android 11 to 13 it could also stay offline, even after a restart of the
  agent from the controller. The kiosk and the agent now come back by themselves.

## [0.5.3] - 2026-12-24

- **Add a panel** says how far an Android tablet is after scanning the QR code: whether it has asked for
  the app, is downloading it, or has it. Android itself says nothing for about 10 minutes when it can't
  reach the controller, and then not why.
- Fixed: a short Wi-Fi problem while an Android tablet downloaded the app ended its setup. It now goes on
  where it was.
- **Add a panel** shows the commands to set an Android tablet up over USB, filled in, for tablets that
  don't take the QR code, and `agent-android/README.md` says how.
- The guides say how to factory reset a Galaxy Tab A7 from its recovery menu, what to do with a tablet
  that lay flat for long, and what a Synology NAS must allow to deploy from a container on it.
- Fixed: on Android tablets, a page can show something full screen, such as a camera stream. Its own
  button, or Back, returns to the page as it was.

## [0.5.2] - 2026-12-23

- Updated: `ws` 8.23.4 and `fastify` 5.12.10, the libraries behind the controller's connections, with
  their security fixes. Updating the controller is recommended.

## [0.5.1] - 2026-12-23

- The documentation is checked against the code again. Trying the Android app over USB from the demo
  has steps that work, *Getting started* says where the Homey app is, and `deploy/README.md` how to add
  a setting to the Compose file with HTTPS.
- The website says how to get the Homey app and answers common questions, and its diagram can be read on
  a phone. It no longer says that you build the tablets' software yourself.
- `pnpm demo`'s tablets report this version instead of 0.2.0.
- Fixed: on the admin page, a panel opened from further down the list opened scrolled down, past its
  live picture. Every page now opens at its top, and going back returns to where you were.

## [0.5.0] - 2026-12-23

Setting Panelkeeper up takes about half the steps it did, and no developer tools. Existing
installations keep working without a change: a password hash and an update key in the settings stay in
force.

- New: **one Docker command for the tablets' software**, shown under *Add a panel* and *Updates*. It
  makes your signing keys, signs the released Android app or Linux software with them and uploads it,
  or builds the USB installer for a Linux tablet. No Node.js, Android SDK or checkout needed; your keys
  stay in the folder you run it in. Building it all yourself still works.
- New: the **admin password is chosen in the browser**, with a one-time code from the controller's log.
  Change it under *Settings*; `forget-password` in the container is for a forgotten one.
- New: a **Compose file with HTTPS included** (`deploy/https`), which gets and renews a certificate for a
  free DuckDNS name or your own domain.
- New: the *Get started* list **checks the controller's address** as a tablet would, and says what is
  wrong and how to fix it.
- New: the demo runs with Docker only: `docker run --rm -it -p 127.0.0.1:8470:8470
  ghcr.io/thomassidor/panelkeeper demo`.
- The controller names every missing or wrong setting at once, in words. Only `PK_PUBLIC_URL` is
  required.
- The Linux installer refuses settings that are still the example's, and needs no SSH key when SSH is
  off.
- Every release's Linux installer is installed in a virtual machine before the release is published.
- The guides are one path from nothing to a tablet on the wall, then updating, backups and restoring.

## [0.4.4] - 2026-12-22

- Fixed: `deploy:controller` could publish the old image as `latest`, when it used the Docker of the
  controller's own machine and that machine pulled its images during the deploy.
- A patch for an older version no longer moves the image's `:latest` back to it: `:latest` and
  GitHub's *Latest* mark go only to the highest version, and `:0.4` only to the highest 0.4.x.
- Admin page:
  - The cards on the Panels page keep the keyboard focus, and a click on them, when a panel reports.
  - Errors say what went wrong in words, such as *The panel is offline.*, instead of a code and a
    message about a *device*.
  - A time picked in Settings is saved also if the page is closed or reloaded within the second.
- Linux tablets:
  - A camera, battery or touchscreen that turns up after the agent started is found within five
    minutes, without a restart. The same goes for a touch reader that stopped.
  - The tablet's own status page shows the panel's name after it was renamed, instead of the one it was
    set up with.
  - A brightness that couldn't be set is tried again after 30 seconds, not only when it changes.
- Homey:
  - *Dim at night* stays off when turned off, also for a panel with several windows in its brightness
    schedule: it turned itself on again with the next one. It now turns the whole schedule off, and on
    again as it was.
  - A panel says so when the controller refuses the API token, instead of *Can’t reach the Panelkeeper
    controller*.
  - A panel that is removed while it is offline shows as removed at once.
  - Events that came between connecting and losing the connection again are no longer missed.
- With every Android app deleted, an app signed with another key is refused as long as there is an
  Android panel: it couldn't be installed there.
- Live pictures come through nginx without `proxy_buffering off`, as the events do.
- A `HEAD` request to an event or picture stream no longer starts one that never ends.
- Installer: a quoted value in `.env` followed by a comment that ends in a quote too is read right.
- Android tablets:
  - *Show the status bar* shows it: the time, battery and connection, above the page. It can't be
    pulled down, so it is no way out of the kiosk.
  - Maintenance that ran out while the tablet slept ends when its screen comes on, instead of leaving
    the kiosk open for the rest of the time.
  - The PIN pad closes when nobody presses a key for a minute.
  - A page that redirects to an address whose certificate isn't trusted shows the error page, and is
    tried again.
  - A brightness that couldn't be set is tried again after 30 seconds, not only when it changes.
  - A camera that someone is watching turns its picture when the screen turns. It did so only the
    next time it was opened, or when a setting changed.

## [0.4.3] - 2026-12-22

- keeperkit 0.10.0, the sign-in library:
  - Guessing the admin password from many addresses is slowed too: after 20 wrong passwords, one try
    every 30 seconds. A browser or address that has logged in before isn't held up by it, and the
    login is never locked. The browser is recognised by a new cookie, `pk_known`.
  - `hash-password` makes a stronger hash. Your password keeps working with the hash you have, which
    stays as strong as it was: to replace one that starts with `scrypt:32768:8:1:`, see *Changing the
    admin password* in `deploy/README.md`. Checking a password takes about three times as long (half
    a second on a small NAS) and no more memory.

## [0.4.2] - 2026-12-22

- The controller image can make the admin password's hash again. In the images 0.3.0 to 0.4.1 the
  setup guide's `hash-password.ts` command stopped at a missing file.
- Linux tablets:
  - A panel whose zoom gave its screen a size that isn't whole, such as 110 %, could never connect.
  - A page that fails to load after a reload, or when it goes somewhere by itself, gets the error page
    and is tried again. It stayed on the browser's own error page for good.
  - Going to a new page while the last one is still loading no longer shows an error first.
  - *Reload the page* loads the page again when the error page is showing, and the error page stays
    black while the screen is off.
  - A command that doesn't stop at its timeout is killed, instead of holding up every later command and
    setting.
  - A power cut just after setting up a panel can't leave its credentials empty.
  - An update sent while the last one was finishing no longer fails with *the downloaded update is
    missing*.
- A camera that stops on the tablet no longer leaves person detection on the controller waiting for
  good: it is started again.
- A setting sent through the API as the wrong kind of thing, such as `{"kiosk": 5}`, is refused. It
  put that whole section back to its defaults.
- Homey app:
  - After losing the controller for a while, it no longer starts Flows for what happened and was over
    meanwhile, such as *the battery dropped below*, nor *the panel went offline* for panels that only
    need a moment to find the controller again.
  - The motion alarm no longer stays on after an app update or a Homey restart.
  - *Show a page for N minutes* goes back also if another page couldn't be shown meanwhile, and tries
    again if going back fails.
  - Two Flows that wake the screen at once no longer turn it off too early.
  - Changing one person detection setting leaves the watched camera as it is.
  - The Panels widget keeps showing why a change failed, and the settings page doesn't save an address
    that isn't a Panelkeeper controller's.
- Admin page:
  - Leaving a page quickly no longer brings it back over the next one, nor keeps a tablet streaming its
    screen to nobody.
  - Live updates come back after a restart of the controller, and so does the live picture after a
    tablet loses its Wi-Fi for a moment. The count of online panels no longer misses changes.
  - Saving a setting no longer throws away what you are typing in the next one, or moves the keyboard
    away from a slider.
  - An emptied brightness in the schedule isn't saved as 0 %.
  - Installing an Android update says that Android can't go back by itself.
  - A maintenance PIN has at most 12 digits, as many as the tablet lets you type.
  - A panel name with ` #` in it reaches the Linux installer whole.
  - And smaller things: quick swipes on the live screen, messages in the large view, *Recently*, the
    fields a panel refused, and words in the history.
- Android tablets:
  - The time zone from the settings is used. Android ignored it unless its own automatic time zone was
    off.
  - *Panel not registered* and *Update required* stay until the controller lets the panel in again.
  - The camera can't stay on after the last viewer leaves while the tablet is busy.
- Removing a panel cancels the update it was waiting for, so the update can be deleted.

## [0.4.1] - 2026-12-22

- keeperkit 0.9.0, the sign-in library, with the fixes from a review of it. You sign in as before,
  and API tokens, setup codes and enrolled panels keep working. Tablets and the Homey app need no
  update.

## [0.4.0] - 2026-12-22

- The admin login, its sessions, and API and enrollment tokens use keeperkit, the sign-in library
  of the project's other apps. API tokens, setup codes and enrolled panels keep working.
  - `hash-password` makes a scrypt hash. An argon2 `PK_ADMIN_PASSWORD_HASH` still works for now, with
    a warning at start: make a new one, because a later release stops reading it.
  - After a wrong password that address waits before it may try again (1 s, doubling up to 30 s),
    and the login page says how long; a few logins are checked at once instead of one.
  - Panels' secrets are kept as their SHA-256, which is as safe for 32 random bytes and makes
    connecting cheap. Each panel's is changed over at its next connect.
  - API token ids and setup code ids in the API are now numbers (as strings).

- Brightness can follow the sun: turn on *Follow the sun* in a panel's settings, and it fades to
  its brightness after dark as the sun sets, and back as it rises. You choose where the panel
  is on a map, which is part of the controller and loads nothing from elsewhere. `PK_LOCATION` sets
  it for new panels.
- A panel that follows the sun can adjust to the light in the room as well, if it has a light
  sensor: turn on *Adjust to the light in the room*, and teach it the room once with the lights on
  and once with them off.
- The brightness schedule fades too, over 15 minutes, instead of changing at once. A brightness
  set by hand stays until the next fade.
- A panel's Overview shows the light in the room, on tablets with a light sensor that works. *More
  details* says so when a tablet has none.
- Homey app: each panel has the buttons *Reload the page* and *Show its own page*, and in its
  settings the maintenance actions *Clear the cache*, *Restart the panel* and, on Android, *Let
  people leave the kiosk*. None of them takes a Flow.
- Homey app: a panel with a light sensor that works shows the light in the room, in lux, and Flows
  can use it.
- A 12- or 24-hour clock for the admin page, under *Settings*, *General*. *Automatic* writes times
  as your browser does.
- `PK_LOCAL_ENV` points `deploy:controller`, `deploy:website` and `update:tablets` at a settings
  file outside the checkout, such as in a private repo that has Panelkeeper as a submodule.
- Fixed: on a phone, a panel's More menu opened partly off the left edge of the screen.
- `deploy:controller` also works with Docker on another machine (`DOCKER_HOST`, or a mounted
  Docker socket): it tries the new image out from inside its container.
- The website has a section on how a panel's brightness follows the sun and the light in the room.
- The website's Homey section shows the app's Panels widget and more of its Flow cards.
  `homey-app/artwork/screenshots.sh` takes the widget's screenshots again.
- Homey app: saving the settings page without changes no longer makes every panel unavailable
  for a moment.
- Homey app: after a lost connection, an event over a minute old still updates the motion alarm
  and *Needs attention*; only its Flows don't start.
- Homey app: *Wake the screen* starts its time over at each touch, and leaves the screen on if
  someone turned it off and on again meanwhile, or if its state isn't known.
- Homey app: *Show a page for a while* goes back to the panel's own page after an app restart too.
- Homey app: each screenshot or photo from a Flow is an image of its own, so a later one no longer
  replaces it.
- Homey app: the Panels widget shows times in Homey's language, not the browser's.

## [0.3.0] - 2026-12-14

- Fixed: an update could be deleted while a panel was still waiting for it, once more than 200
  newer deployments had been made. A restarted controller also kept watching only the newest 200.
- A website: one page on what Panelkeeper is, the admin page, the Homey app, the tablets it runs on,
  the demo and the guides, in `website/`: `pnpm site` to see it, `pnpm deploy:website` to put it on
  your own host, with its canonical address, structured data, `robots.txt` and `sitemap.xml`.
- Linux installer: `PK_SSH=lan` allows SSH logins only from private addresses, and `PK_SSH=off`
  turns SSH off. The default, `on`, works as before.
- Linux tablets: the kiosk and the agent are no longer in the `input` group, which could read every
  keystroke; the agent reads the touchscreen only, through a udev rule. Tablets installed before
  keep the group until you run `sudo gpasswd -d kiosk input && sudo gpasswd -d panelkeeper input`
  after updating, and restart.
- Linux tablets: `file://` pages are blocked in the kiosk, so a keyboard at the tablet can't show
  what is on its disk.
- Linux tablets: SATA and PCIe link power saving are off by default, because some hardware gets
  disk or Wi-Fi errors with them. `{"sata": true, "pcie": true}` in `/etc/panelkeeper-power.json`
  turns them back on.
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

- Controller: two requests that stopped it, from anyone who could reach its port, no longer do (an
  upgrade request whose address doesn't parse, and a tablet's connection dropping while its secret
  is checked).
- Controller: `PK_TRUST_PROXY=true` now trusts one proxy, so a client can't pick its own address to
  fill the login queue or write the audit log; set a number for more proxies in a row. Without the
  setting, a request through a proxy logs a warning.
- Controller: revoking an API token or logging out ends the event streams and live views they
  opened; a panel removed while it reconnects stays off; a proxy's HTTP Basic auth no longer breaks
  the admin page; the audit log keeps a year, at most 200,000 entries, and records cancelled
  deployments.
- Tablets back off from a busy controller instead of retrying every second, and answer a config
  they can't read with what is wrong instead of ignoring it. Config timings stop at a day.
- Linux: a web page can no longer fake touches to keep the screen awake; the agent no longer stops
  when waking the screen on a touch fails; a config is applied part by part, and a failed charge
  limit is tried again; the kiosk reads `kiosk.env` instead of running it; the agent's service has
  a tighter systemd sandbox.
- Linux installer: the copied installer files, which hold the setup code, are readable only by root
  and removed even when the install fails; `build.sh` checks the time zone and keyboard layout;
  `test-vm.sh` deletes only a directory it made.
- Android: a tablet whose saved keys can't be read says "Set up again" instead of crashing at every
  start; the app follows no redirects from the controller, so a setup code can't be sent on over
  plain HTTP; five wrong PINs block the prompt for 5 minutes even across a reboot; a corrected setup
  code takes effect without a restart; kiosk pages can't open the tablet's files; the panel's
  screens say *setup code* and *panel*.
- Homey: the settings page no longer shows the saved API token (leave the field empty to keep it)
  and warns about http:// addresses; the app no longer leaves a connection open when fetching the
  panels fails, and backs off from a proxy that closes the event stream at once.
- Docker: the compose file drops all Linux capabilities and sets no-new-privileges; copy those
  lines into your own compose file.
- Linux: a Bluetooth keyboard's, mouse's or pen's battery is no longer reported as the tablet's
  battery.
- Linux: new installs leave out the unused `v4l-utils` and `jq` packages.
- Linux installer: `build.sh` refuses an `http://` controller address, over which the tablet
  would send its setup code and credentials unencrypted, unless you pass `--insecure`.
- Linux: a USB keyboard at the tablet types with the layout chosen at install (`PK_KEYBOARD`), not
  always US.
- Linux installer: the Wi-Fi settings are optional. Without them, the installer and the tablet use
  a network cable only.
- Linux agent: the bundled Node.js is pinned to one release and its SHA-256, so two builds of a
  commit bundle the same Node; `pnpm --filter @panelkeeper/agent-linux update-node` moves the pin.
- Controller: `PK_RTSP_ALLOW` limits who can connect to the live-video (RTSP) port, for example to
  Homey's address; the controller hangs up on anyone else and logs their address.
- A fork can build signed tablet updates with GitHub Actions: the **Tablet updates** workflow signs
  them with keys stored as repository secrets, or with throwaway keys to try it
  ([docs/updates.md](docs/updates.md)).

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

[0.5.6]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.5.6
[0.5.5]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.5.5
[0.5.4]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.5.4
[0.5.3]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.5.3
[0.5.2]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.5.2
[0.5.1]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.5.1
[0.5.0]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.5.0
[0.4.4]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.4.4
[0.4.3]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.4.3
[0.4.2]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.4.2
[0.4.1]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.4.1
[0.4.0]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.4.0
[0.3.0]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.3.0
[0.2.0]: https://github.com/thomassidor/panelkeeper/releases/tag/v0.2.0
