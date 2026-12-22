# Security

## Reporting a vulnerability

Please report security problems privately, through GitHub: the repository's **Security** tab →
**Report a vulnerability**. Don't open a public issue for them. You should get an answer within a
week. Panelkeeper is maintained in spare time, so a fix may take longer; you'll hear how it goes.

Only the latest release gets security fixes while Panelkeeper is at 0.x.

## What Panelkeeper is built for

Panelkeeper runs wall tablets in a home or a small office. It assumes:

- **The controller is on your local network, behind HTTPS.** Tablets, browsers and Homey reach it
  by a name with a certificate they trust (`deploy/README.md`). Don't make its ports (8470 for
  HTTP, 8554 for RTSP video) reachable from the internet. Use a VPN to manage it from away.
- **Live video (RTSP) isn't encrypted.** An address with a random ticket, valid for an hour,
  stands in for a login. Anyone who can listen to your LAN can watch a stream that is being
  played. Limit port 8554 to the devices that need it, with `PK_RTSP_ALLOW` or a firewall
  (`docs/03-controller.md`, Decisions 23 and 37).
- **Devices only connect out**, to the controller. The agents listen on no network port except
  on localhost.

## Who can do what

| | Can |
|---|---|
| **Admin** (password, browser session) | Everything, including API tokens, remote commands (`system.exec`) and the settings that allow them |
| **API token** (Homey, scripts) | Read devices and their state, change their config, send commands, watch screens and cameras, send touches and keys, enroll and remove devices, make and delete setup codes, upload, deploy and delete signed updates, read the audit log. Not: manage API tokens, turn on remote commands, send `system.exec` (`docs/03-controller.md`, Decision 26), or install an older version than a tablet runs (Decision 29) |
| **Device** (its own secret, from enrollment) | Report its own state and events, and take its own config, commands and updates |

- The admin password is stored as a scrypt hash (`PK_ADMIN_PASSWORD_HASH`). Only a few logins
  are checked at once, and every wrong password makes that address wait longer. Guesses from many
  addresses together are slowed to one every 30 seconds, without holding up a browser that has
  logged in before (Decision 25). Sessions are kept in
  memory, with `HttpOnly`, `SameSite=Strict` cookies; changes from another origin are refused.
- API tokens and device secrets are stored as hashes. Treat an API token like the admin password
  minus remote commands: whoever has it can see your cameras and use your tablets' screens.
- Enrollment tokens expire after 24 hours (or a time you choose) and after their number of uses.
  An installer USB stick holds one, and your Wi-Fi key: keep the stick safe, and wipe it once
  the tablet is set up.

## Updates

Updates are signed with **your own** Ed25519 key (`pnpm signing-key`, `docs/updates.md`):

- The controller only accepts an update signed with the key in `PK_ARTIFACT_PUBLIC_KEY`.
- Linux tablets check the signature again, with the public key they got when they were
  installed (`/opt/panelkeeper/update-key.pem`), before they install anything.
- Android only installs an update signed with the same certificate as the installed app
  (`agent-android/secrets/release.jks`).

Keep `secrets/signing.key`, `agent-android/secrets/release.jks` and
`agent-android/keystore.properties` safe, and back them up: they are gitignored. Without them you
can't update your tablets; anyone who has them, and can reach your controller with an API token,
can install software on them.

## The tablets

- **Linux:** the kiosk runs as its own unprivileged user. The admin account set at install logs
  in over SSH with your key only (no password); `PK_SSH=lan` at install limits that to private
  addresses, and `off` turns SSH off. Remote commands are off unless the device's config turns
  them on, and running them as root also needs a sudoers file you install by hand
  (`docs/04-agent-linux.md`, Decision 36).
- **Android:** the app is the tablet's device owner. Release builds turn off factory reset from
  Settings, safe mode and USB debugging, and keep the tablet in the kiosk. Leaving it for a few
  minutes takes the maintenance PIN on the tablet, if one is set, or a maintenance command from
  the controller (admin or API token). Removing Panelkeeper means a factory reset from the
  recovery menu (`agent-android/README.md`).
