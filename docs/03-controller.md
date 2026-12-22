# 03 — Controller

Node.js 24 LTS + TypeScript. Libraries: Fastify (HTTP), `ws` (WebSocket), `qrcode` (QR codes) and keeperkit (the admin login, its sessions, API and enrollment tokens; Decision 39). Node built-ins do the rest: `node:sqlite` (storage) and `crypto`'s Ed25519 (update signatures) (Decision 3). Admin UI: server-rendered HTML and a little vanilla JS, with no frontend framework and no build step.

## 1. Deployment

- Single image `ghcr.io/thomassidor/panelkeeper`, multi-arch (amd64 and arm64).
- `deploy/docker-compose.yml` for any Docker host (a NAS or small home server):
  - Volume `/data` (`PK_DATA_DIR`) → the SQLite database `panelkeeper.db`, uploaded updates in `artifacts/`, and daily copies of the database in `backups/`.
  - Env: `PK_PUBLIC_URL` and `PK_ARTIFACT_PUBLIC_KEY` are required; the controller doesn't start without them. The others are `PK_ADMIN_PASSWORD_HASH`, `PK_TIMEZONE`, `PK_LOCATION`, `PK_TRUST_PROXY`, `PK_RTSP_PORT` (live video; off if unset), `PK_RTSP_ALLOW` (who may connect to it; Decision 37), `PK_PORT`, `PK_HOST`, `PK_DATA_DIR`, `PK_LOG_LEVEL` and `PK_ALLOW_INSECURE_HTTP`. The settings reference in [deploy/README.md](../deploy/README.md#settings-reference) has their defaults and meaning; `controller/src/settings.ts` reads them.
- Health check: `GET /healthz` → `200 {"ok":true,"version":"…","build":"…"}` (`build` is `null` outside a published image).
- Backups: back up the `/data` volume with the host's own backups; `deploy/README.md` says how. The controller also keeps daily copies of its database there (Decision 15).

## 2. Data model (SQLite)

```
devices(id PK, name, platform, model, serial, created_at, last_seen_at, revoked_at,
        secret_hash, agent_version, protocol, capabilities JSON, hello JSON)
device_state(device_id PK FK, state JSON, updated_at)
device_config(device_id PK FK, version INT, config JSON, updated_at, applied_version INT, apply_errors JSON)
enrollment_tokens(token_hash PK, created_at, expires_at, max_uses, use_count, used_at, used_by_device_id, label, platform)
api_tokens(id PK, name, token_hash, created_at, last_used_at, revoked_at)
artifacts(id PK, platform, version, filename, sha256, signature, size, uploaded_at, deleted_at)
deployments(id PK, artifact_id FK, device_id FK, status, created_at, finished_at, error)
audit_log(id PK, ts, actor, device_id, action, params JSON, result JSON)
settings(key PK, value)
```
Config defaults live in code; `device_config.config` stores the full merged object so agents always receive a complete config. A revoked API token keeps its row with `revoked_at` set. A deleted artifact loses its file but keeps its row with `deleted_at` set, because deployments refer to it. The schema changes only by migrations appended in `controller/src/store.ts`.

## 3. REST API (`/api/v1`, for Homey app and scripts)

Auth: `Authorization: Bearer pk_api_…`, or the admin UI's session cookie. A few things are for the admin session only (marked below). JSON everywhere except media.

| Method & path | Purpose |
|---|---|
| `GET /info` | `version`, `protocol`, `publicUrl`, `wsUrl`, `defaultTimezone`, `artifactPublicKey`, `androidSignatureChecksum` (empty until an Android app is uploaded), `clock` |
| `PATCH /settings` | `{ clock }`: `auto`, `12h` or `24h`, how the admin page writes times (admin session only, Decision 38). Audited |
| `GET /devices` | List devices with online flag, capabilities, latest state |
| `GET /devices/:id` | One device incl. config and state, its `recentEvents` (newest first, in the shape `GET /events` sends them plus `type`) and `lastPersonAt` (Decision 32) |
| `PATCH /devices/:id` | Rename. Pushes the config, whose `name` is always the device's name now |
| `DELETE /devices/:id` | Revoke (closes WS with 4003) |
| `GET /devices/:id/config` | Desired config + applied version |
| `PATCH /devices/:id/config` | JSON merge-patch; bumps version; pushes to device if online. Turning on `linux.execAllowed` or `linux.execAsRoot` needs the admin session (Decision 26) |
| `POST /devices/:id/commands` | `{ name, params, timeoutMs? }` → waits for `result` (`timeoutMs` 100–120000, default 10 s) → `200 { ok, data }` / `409 device_offline` / `504 timeout` (Decision 7). `system.exec` needs the admin session (403 `forbidden` with a token) |
| `GET /devices/:id/screen.jpg` | Fresh screenshot (runs `screen.capture`). Query: `maxWidth`, `quality` |
| `GET /devices/:id/camera.jpg` | Fresh camera snapshot. Query: `cameraId` (default: the first camera), `maxWidth`, `quality` |
| `GET /devices/:id/screen.mjpeg` | Live MJPEG (`multipart/x-mixed-replace`). Starts stream on first viewer, stops 5 s after last viewer leaves. Query: `fps`, `maxWidth`, `quality` |
| `GET /devices/:id/camera.mjpeg` | Same for a camera. Query: also `cameraId` (default: the first camera) |
| `POST /devices/:id/video` | Live video from a camera, for Homey. Body: `{ cameraId? }` (default: the first camera). Returns `{ url }`, an RTSP address. 404 `video_off` without `PK_RTSP_PORT` (Decision 23); 409 `device_offline`; 400 `not_supported` (no camera) or `invalid_params` (no such camera) |
| `GET /events` | Server-Sent Events: `device.online`, `device.offline`, `device.removed`, `device.state` (patch), `device.event`, `device.config.applied`, `deployment`. Supports `Last-Event-ID` replay from a 500-event ring buffer |
| `POST /enrollment-tokens` | `{ label, platform, ttlHours?, maxUses?, wifi? }`: `ttlHours` 1–720 (default 24), `maxUses` 1–100 (default 1); `wifi` is `{ ssid, password?, security? }` (`WPA`, `WEP` or `NONE`, else 400), Android only (Decision 13). → `{ id, token, expiresAt }`, plus for Linux `linux: { PK_CONTROLLER_URL, PK_ENROLLMENT_TOKEN, PK_DEVICE_NAME, PK_TIMEZONE }` and for Android `androidQr: { png (base64), payload, warnings[] }` |
| `GET /enrollment-tokens` | List, each with its `id` (no plaintext tokens) |
| `DELETE /enrollment-tokens/:id` | Deletes the token, so nothing more can enroll with it; devices already enrolled are unaffected. 204, or 404 if unknown. Audited (Decision 39) |
| `POST /artifacts` | Uploads a signed update: the body is a `.pkupdate` file, sent as `application/octet-stream` (Decision 19). Controller computes sha256 and verifies signature against configured public key. → 201. Errors: 400 `bad_signature` / `invalid_update`; 409 `exists`, `other_certificate` (Decision 13) or `no_signing_key`; 413 `too_large` above 512 MiB; 400 `invalid_request` for a body that isn't `application/octet-stream` |
| `GET /artifacts` | List |
| `DELETE /artifacts/:id` | Deletes the file; 409 `in_use` while a deployment of it is `pending` or `sent` |
| `POST /deployments` | `{ artifactId, deviceIds: [] \| "all-<platform>" }` → sends `agent.update` to online devices, queues the rest until they reconnect → 201. 409 `busy` if a target is already installing (Decision 21); an older version than a device runs needs the admin session (Decision 29) |
| `GET /deployments` | Status per device, the newest 200 |
| `DELETE /deployments/:id` | Cancels one that is still waiting for its device; 409 `not_pending` otherwise |
| `GET /audit?deviceId=&limit=` | Audit log, newest first; `limit` default 100, at most 1000 |
| `POST /api-tokens`, `GET /api-tokens`, `DELETE /api-tokens/:id` | Token management (admin session only). `DELETE` revokes the token; it stays listed with `revokedAt` |

### Live pictures and video

Every viewer of the same device's screen, or of the same camera, shares one agent stream (Decision 11). The controller sends `stream.keepalive` to the agent every 5 s while anyone watches. Snapshots are cached for 2 s, because Homey may poll (Decision 10). Live video for Homey is RTSP, from the controller itself (Decision 23):

```mermaid
flowchart LR
  T["Tablet agent"] -- "JPEG frames (WebSocket)" --> F["Fan-out"]
  F -- MJPEG --> B["Admin UI, scripts"]
  F -- "JPEG" --> E["ffmpeg (controller encodes)"]
  T -- "H.264 (tablet encodes, camera.h264)" --> R["RTSP server :PK_RTSP_PORT"]
  E -- H.264 --> R
  R -- "RTP over TCP" --> H["Homey"]
  subgraph Controller
    F
    E
    R
  end
```

`video.encoder` in the device's config chooses the H.264 path: `auto` uses the tablet when it can and falls back to the controller.

## 4. Agent endpoints

- `POST /agent/enroll`: see protocol §1.1.
- `GET /agent/ws`: the WebSocket.
- `GET /agent/artifacts/:id/:filename`: authenticated with device credentials.
- `GET /agent/android/provision.apk`: the current Android agent APK for QR provisioning (unauthenticated, but only the latest signed release; it's useless without an enrollment token).

## 5. Admin UI (`/`)

Password login. The words follow `design.md` §7 (*panel*, *setup code*, *Remove*). The navigation has three pages:

- **Panels**: a card per panel with name, online dot, battery, brightness, URL, agent version and a screenshot thumbnail that refreshes every 10 s while visible. A status report changes a card in place, so it keeps the keyboard focus. Its main action is **Add a panel**. Above the cards, **Get started** lists the steps to a working panel (upload the Android app, add a panel, choose its start page, connect Homey), ticked off from what the controller knows, until the last three are done or the admin hides it (remembered in the browser).
- **Updates**: upload an update (on choosing the file), install it on panels (chosen in a dialog), see how many panels run each, a notice for each platform whose panels don't all run its newest upload, and how installs went.
- **Settings**: **General** (the 12- or 24-hour clock), **Homey and other apps** (API tokens, with the address to enter in Homey) and **About this controller** (version, addresses, signing key, Android app signature).

<img src="images/panels.png" alt="The Panels page: Get started, and a card per panel with its screenshot, battery and brightness" width="640">

### A panel's page (`/devices/:id`)

A header with the name (renamed in place), one line that says whether the panel is all right ("All good", "2 things need attention", "Offline"), **Reload page** and **More** (maintenance mode, clear the browser cache, restart the app, reboot). Below it, banners for what needs attention, each with what to do (offline, refused settings, a page that didn't load, a battery under 25 % that isn't charging), and three tabs chosen by the URL hash (Decisions 31, 32):

- **Overview** (`#overview`, the default):
  - the live picture (MJPEG) of the screen or one camera, picked above it, with a large view (the whole window, full screen where the browser allows, up to 1920 px). On a device with `input`, while **Touch** is on, clicks, drags, typing and pasting become remote touch and keys (`02-protocol.md` Decision 17, Decision 33);
  - the page it shows, with *open another page once* (not saved);
  - **Recently**: its last few events and audit entries in words;
  - **Screen**: on/off and brightness for now (not saved), the next scheduled change, today's brightness schedule as a bar, when it turns off, the last touch and when someone was last seen;
  - **Health**: a verdict per part (battery, Wi-Fi, software against the newest upload, storage, temperature, the light in the room if the tablet has a sensor, running time), with technical details behind *More details*.
- **Settings** (`#settings`): a line on top says whether the panel has applied what is saved (or is offline, or refused it). A control for every config field, in sections (page, screen, brightness, people and camera, time and updates, the Android or Linux tablet, and on Linux remote commands), one row each. Each control saves only its own field as it changes, shows *Saved* for a moment, and a refused field shows the panel's reason. The brightness schedule shows the day it makes; the maintenance PIN is hashed in the browser. **Advanced** holds rarely changed fields and the config as JSON (schema-validated, merged). **Remove panel** is last.
- **Activity** (`#activity`): one timeline by day of the panel's events (from those the controller remembers) and its audit log, with who did what. Filters show all, changes, the panel's events or problems; routine entries (status reports, touches, watching the screen) wait behind a switch, and older changes load on request (up to 1000). Then the panel log (`logs.tail`, 200 to 1000 lines) with warnings and errors marked, to copy or download.

<img src="images/panel-overview.png" alt="A panel's Overview tab: the live screen, the page it shows, Recently, Screen and Health" width="640">

### Add a panel (`/enroll`)

Reached from the Panels page. It makes a setup code (an enrollment token):

- **Android**: the QR code (full screen on a click) with numbered steps, and the token for USB set-up under a disclosure. While no Android app is uploaded, a warning comes before the form.
- **Linux**: the `PK_*` values for the installer's `.env`.

Unused setup codes are listed; used and expired ones on request. A tablet that connects while the page is open is offered for opening.

## 6. Scheduling

The controller does **not** run brightness schedules: agents apply `display.schedule`, `display.sun` and `display.light` themselves, so it keeps working when the controller is down. The controller only stores and sends them.

How an agent works out the brightness is in `02-protocol.md` Decision 21. Every 30 s it moves towards it by at most 4 %. A brightness set by hand (`display.setBrightness` without `persist`) stays until the next fade starts: the rest of a fade that was already under way doesn't count, but the start or end of a schedule window always does, so a panel someone brightened at dusk still goes dark at night. A config that asks for another brightness than the last one applies at once, so that moving a slider shows.

## 7. Tests

- Unit tests for config merge, token lifecycle, signature verification.
- Integration tests boot the controller against an in-memory SQLite and connect 3 simulator agents: enroll → connect → config push → command round-trip → MJPEG fan-out → offline detection → an update deployment queued while offline and delivered on reconnect (`controller/test/updates.test.ts`).

### Decisions

1. **Enrollment tokens can be multi-use.** `maxUses` defaults to 1, so production tokens stay single-use; a multi-use token lets `pnpm sim --count 3 --enroll <token>` enrol several simulated devices. `used_at` / `used_by_device_id` record the most recent use; the audit log records every one.
2. **Error bodies** for every non-2xx response, REST and agent endpoints alike, are `{ "error": { "code", "message" } }` (see `02-protocol.md` §1.1).
3. **Node built-ins instead of native modules**: `node:sqlite` rather than `better-sqlite3`. It is in Node 24, so the image needs no native builds. Passwords are hashed with scrypt, through keeperkit (Decision 39), which is Node's too.
4. **The controller runs its TypeScript sources directly** (Node type stripping, `--conditions=panelkeeper-source`), in Docker too. There is no build step to forget; `tsc -b` only type-checks.
5. **Agent authentication happens before the WebSocket upgrade completes**, so no message can arrive before the handlers are attached. Failures still upgrade and then close with 4003 (rather than answering HTTP 401), so agents see the close code from `02-protocol.md`'s table. A first message that fails the schema closes with 4010 if its `v` or `protocol` is unsupported and 4001 otherwise.
6. **Admin sessions are in memory** (keeperkit's `createStoredSessions` without a database: 30 days, `HttpOnly`, `SameSite=Strict`, `Secure` on https). A restart logs the admin out. When a session ends (logging out, or it expires) the streams it opened close. Cookie-authenticated requests that change anything must carry the `Origin` of `PK_PUBLIC_URL`, or of the request's `Host` (keeperkit's `checkRequest`, with an `Origin` required), so the admin UI works at the address it was opened at. API-token management needs the admin session, so API tokens can't mint more. Failed logins: Decision 25.
7. **Commands are serialised per device**, except those in `INTERLEAVING_COMMANDS` (`packages/protocol`): every `screen.stream.*` and `camera.stream.*` command and `agent.update`, which controller and agents run as they arrive (`02-protocol.md` §5). Unknown device → 404; bad params or a missing capability → 400 (`invalid_params` / `not_supported`); offline → 409 `device_offline`; no result → 504 `timeout`. Failures the agent reports return `200 { ok: false, error }`.
8. **`persist: true`** on `display.setBrightness` and `kiosk.loadUrl` also patches the stored config (and bumps its version) once the command succeeds.
9. **Config PATCH is an RFC 7396 merge patch** onto the stored full config. `null` resets a field to its default; the result must validate or nothing changes (400 `invalid_config`).
10. **Snapshots** (`screen.jpg`, `camera.jpg`) are cached for 2 s per device, source, camera and size, and concurrent requests share one capture. They are not written to the audit log, because Homey polls them.
11. **MJPEG**: all viewers of one device's screen, or of one camera, share one agent stream with the options of the first viewer. Keepalive every 5 s; the stream stops 5 s after the last viewer leaves. A viewer with more than 1 MB unsent is skipped for that frame.
12. **SSE ids** are `<epoch>-<seq>`, where the epoch changes on every restart. A `Last-Event-ID` from another epoch, or older than the 500-event buffer, gets an `event: resync` and the client should refetch. The stream opens with an `id:` line of its own, so a client that drops before the first event resumes from there. A comment heartbeat every 25 s keeps proxies from closing the stream. The streams (this one and the MJPEG ones) have no `HEAD`: Fastify would answer it by starting one.
13. **Android provisioning QR**: the Wi-Fi password is only put in the QR in the response, never stored or audited. The admin extras bundle carries `controllerUrl`, `enrollmentToken` and `name`. The signature checksum is read from the newest uploaded Android app, which `/agent/android/provision.apk` serves. Until one is uploaded that is a 404, and the UI warns that the code won't work. An app signed with another key than the last one is refused, also when every app has been deleted, as long as there is an Android panel it couldn't be installed on.
14. **New devices start with** `kiosk.url = <PK_PUBLIC_URL>/welcome` (a "panel ready" page) `timezone = PK_TIMEZONE` (default UTC) and `location = PK_LOCATION` (default none). Turning on *Follow the sun* for a panel without a location first asks for it on a map, with the pin already at `PK_LOCATION`, else where another panel is.
15. **Backups**: the controller writes a consistent `VACUUM INTO` copy to `/data/backups/` at start-up and daily, and keeps 7, because a file copy of a live WAL database can be torn.
16. **Releases publish a public image**, `ghcr.io/thomassidor/panelkeeper`, from version tags: a GitHub Actions release workflow builds it for amd64 and arm64. A release moves `:<major>.<minor>` only if it is the highest patch of that minor version, and `:latest` and GitHub's *Latest* mark only if it is the highest version published, so a patch for an older version, or an old release run again, moves nobody back (`.github/scripts/release-tags.sh`). CI builds and smoke-tests the image on every push but doesn't publish it. For those who deploy their own builds, `pnpm deploy:controller` builds an image from any checkout and pushes it to a registry of your own, set in a gitignored `deploy/local.env` (`PK_DEPLOY_IMAGE`, `PK_CONTROLLER_URL`). The controller's host pulls the image itself, so the machine that builds it needs no login there. The command pushes only `:<build>` and points `:latest` at it in the registry, never through a local `:latest` tag: when it uses the host's own Docker, the host's scheduled pull moves that tag back to the old image. `/healthz` reports the `build`, which is how the command knows that the controller runs it.
17. Withdrawn (it noted a gap in the §7 tests, which `controller/test/updates.test.ts` now covers).
18. **Enrollment tokens can be deleted**, so a token that leaked can be cancelled before it expires. It is deleted outright, not marked revoked: the audit log keeps the record (`enrollment-token.delete`, with label and use count). Its `id` in the API is the SHA-256 hash it is stored under; the token is 256 random bits, so the hash reveals nothing.
19. **An update is uploaded as one file**, `panelkeeper-<platform>-<version>.pkupdate`: one line of JSON (`{ panelkeeper: 1, platform, version, size, sha256, signature }`) and then the artifact. There is no separate signature to lose, and streaming the body to disk needs no multipart parser. `pnpm release:linux` and `pnpm release:android` write it. Only the artifact is kept, in `<data>/artifacts`.
20. **Every installation has its own update key, and `PK_ARTIFACT_PUBLIC_KEY` is required.** `pnpm signing-key` makes the key pair: the private half stays in `secrets/signing.key` on the machine that builds releases, and the command prints the public half for the controller's settings. The controller doesn't start without a usable key, so an installation can't end up trusting someone else's.
21. **A deployment is** `pending` (the device is offline), `sent` (installing), `done`, `failed` or `cancelled`. A `hello` with the new version makes it `done`; `agent.updateFailed`, an error, or 15 minutes without either make it `failed`. A newer deployment to the same device replaces one that is still `pending`; one that is `sent` has to end first (409).
22. **Any signed version can be deployed, including an older one**, so a bad release can be undone by deploying the one before it. Only the admin may deploy an older one (Decision 29).
23. **Live video is RTSP, served by the controller itself** on `PK_RTSP_PORT` (8554 in the compose file; unset turns it off). The H.264 comes from the tablet, or ffmpeg in the image makes it from the camera's JPEGs at 10 fps; the controller passes it on as RTP packets over TCP. A server of its own rather than a go2rtc sidecar: one container and no second set of credentials, for a few hundred lines of code. Homey only asks for an address, so the server behind it can still be swapped.
    - A camera runs only while someone watches; all viewers of a camera share it. At most 4 cameras are encoded here at once, two threads each.
    - The address contains a random ticket, valid for an hour to start watching, in place of a login. RTSP isn't encrypted, so anyone who can listen in on the LAN could see the video. The port must never be opened to the internet; `PK_RTSP_ALLOW` limits who may connect (Decision 37).
    - **`video.encoder` in a device's config says where to encode** (Homey's device settings have it too). With `auto`, a tablet that reports `camera.h264` does it, at 15 fps and about 2 Mbit/s, and the controller only cuts the stream into packets, without ffmpeg. If the tablet can't start, or sends no video for 8 s while starting, the controller encodes after all; `tablet` rules that out. A change counts from the next time someone starts watching.
24. **Person detection runs on the controller for tablets that can't do it.** A device whose config names a camera in `detection`, with `where` "controller", or "auto" and no `camera.detect`, gets one shared JPEG stream of that camera (2 fps, 640 wide); the controller looks at it with the same code the Linux agent uses (`packages/detect`), and publishes `person` events as if the tablet had sent them. With `wakeScreen` it sends `display.setPower` when someone comes and, if it woke the screen, when they have gone. It starts and stops as devices connect and their config changes, and tries again 10 s after a stream ends by itself. A tablet can't say that its camera stopped, so the controller ends a camera stream that brings no picture for 30 s (`cameraStallMs`).
    - **The model is YOLOX-nano** (Megvii, Apache-2.0, 3.7 MB, committed in `packages/detect/model`), run by ONNX Runtime (`onnxruntime-node`, MIT) on one thread: about 20 ms a picture in the controller image on a desktop. It finds people among COCO's 80 kinds of things; nothing else is used. ffmpeg makes each picture the model's input, so no image library is needed. Not YOLOv8: it is AGPL.
    - **ONNX Runtime's Linux build sends usage data to Microsoft** unless `ORT_DISABLE_TELEMETRY` is set when it loads. `packages/detect` sets it before loading the library, and the image sets it too.
    - **The image keeps only ONNX Runtime's binaries for its own architecture**, Linux x64 or arm64 (about 46 MB); the package carries every platform's (300 MB).
    - Someone counts as gone after 10 s without a sighting (`goneAfterMs`), so a person the model misses in a picture or two, or who turns away for a moment, doesn't make Homey's motion sensor flicker, while the alarm still ends soon after people leave.
25. **Logins are limited by address and for the admin account, and only a few are checked at once** (keeperkit's `createSignInLimit` and `createCheckQueue`). After each wrong password the address must wait longer before it may try again (1 s, doubling up to 30 s), and after 10 within 15 minutes until those 15 minutes are over; the login page says how long. The account has 20 wrong passwords, wherever they come from, and gets one back every 30 s: guessing from many addresses is slowed, and the login is never locked. A browser that has logged in before (the `pk_known` cookie, for a year) or an address that has (in memory) has an allowance of its own, so strangers' guesses don't hold the admin up. The cookie logs nobody in. It is signed with a key made from `PK_ADMIN_PASSWORD_HASH`, whose salt is random, so there is no other secret to keep, and a new password forgets the known browsers. Two passwords are checked at a time and 16 more wait, at most 2 from one address, beyond which a login is refused at once ("too many login attempts"): many guesses at once can't use up the memory, and one address can't keep the queue full and lock the admin out. Behind a reverse proxy the limits need `PK_TRUST_PROXY` (Decision 34): without it every client has the proxy's address. Wrong logins are audited. `PK_ADMIN_PASSWORD_HASH` is keeperkit's scrypt hash (N=2^15, r=8, p=3: 32 MiB and about 0.5 s on a small NAS, so at most 64 MiB at once, and about 5 s with the queue full). One with a lower p, from an earlier release, keeps working and stays as it is until the admin makes a new one, because the controller can't write its own settings; an argon2id one that an earlier release made is still read, with a warning at start, until a later release drops it.
26. **Only the admin can turn on remote commands or send `system.exec`.** `system.exec` can run anything on a tablet, so an API token (Homey's, or a script's) gets 403 `forbidden` for a config patch that turns `linux.execAllowed` or `linux.execAsRoot` on, and for the command itself. A token may still turn them off, and change other settings while they are on.
27. **`PK_TRUST_PROXY` takes client addresses from `X-Forwarded-For`**, for the audit log and the login limit. It is off by default, because without a proxy that sets the header anyone could write their own address there. Turn it on only behind a reverse proxy; which hops it trusts is Decision 34.
28. **The admin UI follows `docs/design.md`**: the teal header with the mark, the panel cards, the colours, and *panel* in place of *device* in its text (the API keeps `device`). Its fonts are served from `/ui/fonts/` and its mark and favicon from `/ui/mark.svg` and `/ui/mark-night.svg`; `/ui/` serves only the files `UI_FILES` lists. The login page sits on the brand teal, and `/welcome`, which a tablet shows, in the panels' night colours with large type.
29. **Only the admin can deploy an older version than a tablet runs**, by `major.minor.patch`. An older release may bring back a hole a newer one closed, and on Linux its system files replace the tablet's, so an API token (Homey's, or a script's) gets 403 `forbidden`. Builds of the same version (`0.2.0-<commit>`) and versions that aren't `major.minor.patch` count as not older. The tablets don't refuse older updates themselves, so the admin can still undo a bad release (Decision 22).
30. **Device secrets are kept as their SHA-256**, as API and enrollment tokens are. They are 32 random bytes, so a SHA-256 is as hard to guess as a slow hash, and checking one costs nothing on each connect and update download. A secret that an earlier release stored with argon2 is checked once more at the device's next connect and then replaced by its SHA-256. Those checks take turns (2 at a time and 16 waiting, keeperkit's `createCheckQueue`), beyond which a device is told to try again (close code 1013, or 503 for a download) and reconnects with its usual backoff, not the 15 minutes of 4003. Otherwise anyone who knew a device id could keep the controller busy hashing junk secrets. A later release drops the argon2 path.
31. **A panel's page has three tabs: Overview, Settings and Activity.** Everything saved is on Settings; Overview keeps only actions that aren't saved (`kiosk.loadUrl` and `display.setBrightness` without `persist`); the diagnostics are on Activity. The tab is the URL hash, so links and the back button work without a router, and pictures stream only while Overview is in front. Adding a panel is the Panels page's own action, not a page of the navigation.
32. **The Overview is laid out by the questions people open a panel with, and the controller remembers recent events.** Is it all right (one verdict line, then banners that say what to do), what does it show (one picture, of the screen or a camera), what does the screen do and do next (on/off, brightness for now, the schedule), and how is the tablet (a verdict per part). Rare and interrupting actions are under **More**. To fill **Recently** when the page opens and to say when someone was last seen, the controller keeps each device's last 30 events in memory (`controller/src/recent.ts`), leaving out status reports, touches, people leaving and logs below `warn`, and the time of its last `person` arrival; `GET /devices/:id` returns both. They are not stored: after a restart the list starts empty, which is enough for a glance, and the audit log keeps what lasts. The old hash `#live` still opens the Overview.
33. **Remote touch is off until it is turned on**, with a **Touch** switch above the live screen and another in its large view, and it is off again whenever the page opens. Otherwise a click meant to focus the window or to look closer presses whatever is under it on the panel, where someone may be using it. It isn't remembered, so the next visit can't inherit it by surprise; turning it on is one click.
34. **`PK_TRUST_PROXY=true` trusts one proxy, not every hop.** Fastify's own `true` takes the left-most `X-Forwarded-For` entry, which the client writes itself when the proxy appends to the header (as nginx does), so anyone could pick their own address, fill the login queue with made-up ones (Decision 25) and write anything into the audit log. `true` takes the address the proxy saw, a number trusts that many proxies in a row, and a list of addresses or CIDRs trusts exactly those. Without the setting the controller logs a warning the first time a request carries `X-Forwarded-For`, because then every client shares the proxy's address. keeperkit's `limitKey` reads the setting the same way for the login limits, and counts an IPv6 address by its /64.
35. **The audit log keeps a year, at most 200,000 entries**, because every remote tap and key is an entry. Older entries are deleted at start and after every 1000 new ones. Cancelling a deployment is audited too (`deployment.cancel`).
36. **Streams end with what opened them.** Revoking an API token ends the event streams and MJPEG views it opened, and logging out ends the session's, so a revoked Homey or a shared browser doesn't keep watching. RTSP tickets already handed out stay valid until they expire (an hour at most). An event stream whose reader has more than 4 MiB waiting is ended too; it catches up from the last 500 events when it reconnects, or resyncs.
37. **`PK_RTSP_ALLOW` limits who can connect to the RTSP port.** The port is open to the whole network, and the random ticket in an address is all that stands between a listener and the video. `PK_RTSP_ALLOW` lists IP addresses and CIDR ranges (usually just Homey's); the controller hangs up on any other client before it reads a byte, and logs its address. Unset, anyone may connect. An allowlist rather than an address to listen on, because in Docker the container's own address is all the controller can listen on, while the client's address arrives intact through a published port (iptables NAT). Where Docker's userland proxy hides it, the log shows the address the controller sees. Binding the port to one of the host's addresses is still possible in the compose file (`'192.168.1.10:8554:8554'`).
38. **The clock is one setting for the whole admin page, kept by the controller**, so a phone and a computer show the same. `auto` writes times as the browser does. A browser's own time field always follows the device, so times are picked from an hour and a minute list instead. A choice is saved a second later, for the second list, or at once when the page is closed or put away. The protocol and the API keep `HH:MM` in 24 hours, and a panel's dashboard and the Homey app follow their own settings.
39. **The admin login, its sessions, and API and enrollment tokens come from keeperkit**, the sign-in library the other self-hosted apps of this project share: its password hash (scrypt), login limits and cap on checks (Decision 25), sessions (Decision 6), the check of an `Origin`, and its `tokens` table, where a token is kept as its SHA-256 with a kind (`api` or `enroll`), and an enrollment token has the panel's platform as its scope. A deleted enrollment token is revoked and stays in the table, so the audit log can still name it. Device secrets (Decision 30), the maintenance PIN and RTSP tickets stay the controller's own. keeperkit is installed from a release on GitHub and has no dependencies of its own.
