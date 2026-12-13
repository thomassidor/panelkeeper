# 03 — Controller

Node.js 24 LTS + TypeScript. Libraries: Fastify (HTTP), `ws` (WebSocket), `qrcode` (QR codes). Node built-ins do the rest: `node:sqlite` (storage), `crypto.argon2` (password and secret hashing) and `crypto`'s Ed25519 (update signatures) (Decision 3). Admin UI: server-rendered HTML and a little vanilla JS, with no frontend framework and no build step.

## 1. Deployment

- Single image `ghcr.io/thomassidor/panelkeeper`, multi-arch (amd64 and arm64).
- `deploy/docker-compose.yml` for any Docker host (a NAS or small home server):
  - Volume `/data` (`PK_DATA_DIR`) → the SQLite database `panelkeeper.db`, uploaded updates in `artifacts/`, and daily copies of the database in `backups/`.
  - Env: `PK_PUBLIC_URL` and `PK_ARTIFACT_PUBLIC_KEY` are required; the controller doesn't start without them. The others are `PK_ADMIN_PASSWORD_HASH`, `PK_TIMEZONE`, `PK_TRUST_PROXY`, `PK_RTSP_PORT` (live video; off if unset), `PK_PORT`, `PK_HOST`, `PK_DATA_DIR`, `PK_LOG_LEVEL` and `PK_ALLOW_INSECURE_HTTP`. The settings reference in [deploy/README.md](../deploy/README.md#settings-reference) has their defaults and meaning; `controller/src/settings.ts` reads them.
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
```
Config defaults live in code; `device_config.config` stores the full merged object so agents always receive a complete config. A revoked API token keeps its row with `revoked_at` set. A deleted artifact loses its file but keeps its row with `deleted_at` set, because deployments refer to it. The schema changes only by migrations appended in `controller/src/store.ts`.

## 3. REST API (`/api/v1`, for Homey app and scripts)

Auth: `Authorization: Bearer pk_api_…`, or the admin UI's session cookie. A few things are for the admin session only (marked below). JSON everywhere except media.

| Method & path | Purpose |
|---|---|
| `GET /info` | `version`, `protocol`, `publicUrl`, `wsUrl`, `defaultTimezone`, `artifactPublicKey`, `androidSignatureChecksum` (empty until an Android app is uploaded) |
| `GET /devices` | List devices with online flag, capabilities, latest state |
| `GET /devices/:id` | One device incl. config and state, its `recentEvents` (newest first, in the shape `GET /events` sends them plus `type`) and `lastPersonAt` (Decision 32) |
| `PATCH /devices/:id` | Rename |
| `DELETE /devices/:id` | Revoke (closes WS with 4003) |
| `GET /devices/:id/config` | Desired config + applied version |
| `PATCH /devices/:id/config` | JSON merge-patch; bumps version; pushes to device if online. Turning on `linux.execAllowed` or `linux.execAsRoot` needs the admin session (Decision 26) |
| `POST /devices/:id/commands` | `{ name, params, timeoutMs? }` → waits for `result` (`timeoutMs` 100–120000, default 10 s) → `200 { ok, data }` / `409 device_offline` / `504 timeout` (Decision 7). `system.exec` needs the admin session (403 `forbidden` with a token) |
| `GET /devices/:id/screen.jpg` | Fresh screenshot (runs `screen.capture`). Query: `maxWidth`, `quality` |
| `GET /devices/:id/camera.jpg` | Fresh camera snapshot. Query: `cameraId` (default: the first camera), `maxWidth`, `quality` |
| `GET /devices/:id/screen.mjpeg` | Live MJPEG (`multipart/x-mixed-replace`). Starts stream on first viewer, stops 5 s after last viewer leaves. Query: `fps`, `maxWidth`, `quality` |
| `GET /devices/:id/camera.mjpeg` | Same for a camera. Query: also `cameraId` (default: the first camera) |
| `POST /devices/:id/video` | Live video from a camera, for Homey. Body: `{ cameraId? }` (default: the first camera). Returns `{ url }`, an RTSP address. 404 `video_off` without `PK_RTSP_PORT` (Decision 23); 409 `device_offline`; 400 `not_supported` (no camera) or `invalid_params` (no such camera) |
| `GET /events` | Server-Sent Events: `device.online`, `device.offline`, `device.state` (patch), `device.event`, `device.config.applied`, `deployment`. Supports `Last-Event-ID` replay from a 500-event ring buffer |
| `POST /enrollment-tokens` | `{ label, platform, ttlHours?, maxUses?, wifi? }`: `ttlHours` 1–720 (default 24), `maxUses` 1–100 (default 1); `wifi` is `{ ssid, password?, security? }` (`WPA`, `WEP` or `NONE`, else 400), Android only (Decision 13). → `{ id, token, expiresAt }`, plus for Linux `linux: { PK_CONTROLLER_URL, PK_ENROLLMENT_TOKEN, PK_DEVICE_NAME, PK_TIMEZONE }` and for Android `androidQr: { png (base64), payload, warnings[] }` |
| `GET /enrollment-tokens` | List, each with its `id` (no plaintext tokens) |
| `DELETE /enrollment-tokens/:id` | Deletes the token, so nothing more can enroll with it; devices already enrolled are unaffected. 204, or 404 if unknown. Audited |
| `POST /artifacts` | Uploads a signed update: the body is a `.pkupdate` file, sent as `application/octet-stream` (Decision 19). Controller computes sha256 and verifies signature against configured public key. → 201. Errors: 400 `bad_signature` / `invalid_update`; 409 `exists`, `other_certificate` (Decision 13) or `no_signing_key`; 413 above 512 MiB |
| `GET /artifacts` | List |
| `DELETE /artifacts/:id` | Deletes the file; 409 `in_use` while a deployment of it is `pending` or `sent` |
| `POST /deployments` | `{ artifactId, deviceIds: [] \| "all-<platform>" }` → sends `agent.update` to online devices, queues the rest until they reconnect → 201. 409 `busy` if a target is already installing (Decision 21); an older version than a device runs needs the admin session (Decision 29) |
| `GET /deployments` | Status per device, the newest 200 |
| `DELETE /deployments/:id` | Cancels one that is still waiting for its device; 409 `not_pending` otherwise |
| `GET /audit?deviceId=&limit=` | Audit log, newest first; `limit` default 100, at most 1000 |
| `POST /api-tokens`, `GET /api-tokens`, `DELETE /api-tokens/:id` | Token management (admin session only). `DELETE` revokes the token; it stays listed with `revokedAt` |

Media relay rules:
- Multiple viewers of the same device's screen, or of the same camera, share one agent stream (fan-out in the controller).
- The controller sends `stream.keepalive` to the agent every 5 s while viewers exist.
- Snapshot endpoints cache the last JPEG for 2 s to absorb bursts (Homey may poll).

## 4. Agent endpoints

- `POST /agent/enroll` — see protocol §1.1.
- `GET /agent/ws` — WebSocket.
- `GET /agent/artifacts/:id/:filename` — authenticated with device credentials.
- `GET /agent/android/provision.apk` — the current Android agent APK for QR provisioning (unauthenticated, but only the latest signed release; it's useless without an enrollment token).

## 5. Admin UI (`/`)

Password login. The navigation has three pages; the words follow `design.md` §7 (*panel*, *setup code*, *remove*).
1. **Panels** — cards with name, online dot, battery, brightness, URL, agent version, a live-refreshing screenshot thumbnail (every 10 s while visible). Its primary action is **Add a panel**. Above the cards, **Get started** lists the steps to a working panel (upload the Android app, add a panel, choose its start page, connect Homey), each ticked off from what the controller knows, until the last three are done or the admin hides it (remembered in the browser).
2. **A panel** (`/devices/:id`) — a header with the name (renamed in place), one line that says whether it is all right ("All good", "2 things need attention", "Offline"), **Reload page** and **More** (maintenance mode, clear the browser cache, restart the app, reboot). Below it three tabs, chosen by the URL hash (Decisions 31, 32), and banners for what needs attention, each with what to do (offline, refused settings, a page that didn't load, a battery under 25 % that isn't charging):
   - **Overview** (`#overview`, the default; `#live` still lands here) — the live picture (MJPEG) of the screen or one camera, picked above it, which keeps its shape before the first frame, has a large view (the whole window, full screen where the browser allows, at up to 1920 px), and on a device with `input` takes clicks, drags, typing and pasting on the screen as remote touch and keys while **Touch** is on (`02-protocol.md` Decision 17, Decision 33); the page it shows, with *open another page once* (not saved); **Recently**, its last few events and audit entries in words; **Screen**, with on/off and brightness for now (not saved), a hint of the next scheduled change, today's brightness schedule as a bar, when it turns off, the last touch and when someone was last seen; **Health**, a verdict per part (battery, Wi-Fi, software against the newest upload, storage, temperature, running time) with technical details behind *More details*.
   - **Settings** (`#settings`) — a line on top says whether the panel has applied what is saved (or is offline, or refused it), and a list of the sections jumps to one. A control for every config field, in sections (page, screen, brightness, people and camera, time and updates, the Android or Linux tablet, and on Linux remote commands on their own), one row each: what it sets on the left, the control on the right, *Saved* beside it for a moment after a change, and a refused field marked with the panel's reason. Each saves only its own field as it changes; the brightness schedule shows the day it makes, and the maintenance PIN is hashed in the browser. **Advanced** holds the rarely changed fields and the config as JSON (schema-validated, merged). **Remove panel** is last.
   - **Activity** (`#activity`) — one timeline by day: the panel's events in words, starting from those the controller remembers, and its history from the audit log, with who did it. Filters show all, only changes, only the panel's events or only problems; routine entries (status reports, touches, watching the screen) wait behind a switch, and older changes load on request (up to the audit API's 1000). Then the panel log (`logs.tail`, 200 to 1000 lines), with warnings and errors marked, to copy or download.
3. **Add a panel** (`/enroll`, from the Panels page) — create a setup code (an enrollment token); for Android the QR code, shown full-screen on a click, with numbered steps, a warning before the form while no Android app is uploaded, and the token for USB set-up under a disclosure; for Linux the `PK_*` values to put in the installer `.env`. Setup codes not yet used are listed; used and expired ones on request. A tablet that connects while the page is open is offered for opening.
4. **Updates** — upload an update (on choosing the file), install it on panels (chosen in a dialog), see how many panels run each, a line for each platform whose panels don't all run its newest upload, and how installs went.
5. **Settings** — **Homey and other apps** (API tokens, with the address to enter in Homey) and **About this controller** (version, addresses, signing key, Android app signature).

## 6. Scheduling

The controller does **not** run brightness schedules; agents apply `display.schedule` locally so it keeps working when the controller is down. The controller only stores and distributes it.

## 7. Tests

- Unit tests for config merge, token lifecycle, signature verification.
- Integration tests boot the controller against an in-memory SQLite and connect 3 simulator agents: enroll → connect → config push → command round-trip → MJPEG fan-out → offline detection → OTA deployment queued while offline and delivered on reconnect.

### Decisions

1. **Enrollment tokens can be multi-use** (M0). `maxUses` defaults to 1, so production tokens stay single-use. A multi-use token lets `pnpm sim --count 3 --enroll <token>` enrol several simulated devices with one token, as the roadmap's M0 command implies. `used_at` / `used_by_device_id` record the most recent use; the audit log records every one.
2. **Error bodies** for every non-2xx response, REST and agent endpoints alike, are `{ "error": { "code", "message" } }` (see `02-protocol.md` §1.1).
3. **Node built-ins instead of native modules** (M1): `node:sqlite` replaces `better-sqlite3` and `crypto.argon2` replaces `@node-rs/argon2`. Both are in Node 24, so the image needs no native builds. Argon2id parameters: m=19456 KiB, t=2, p=1 (OWASP's minimum), stored as a PHC string.
4. **The controller runs its TypeScript sources directly** (Node type stripping, `--conditions=panelkeeper-source`), in Docker too. There is no build step to forget; `tsc -b` only type-checks.
5. **Agent authentication happens before the WebSocket upgrade completes**, so no message can arrive before the handlers are attached. Failures still upgrade and then close with 4003 (rather than answering HTTP 401), so agents see the close code from `02-protocol.md`'s table. A first message that fails the schema closes with 4010 if its `v` or `protocol` is unsupported and 4001 otherwise.
6. **Admin sessions are in memory** (30 days, `HttpOnly`, `SameSite=Strict`, `Secure` on https). A restart logs the admin out. Cookie-authenticated requests that change anything must carry an `Origin` of the controller itself. API-token management needs the admin session; API tokens can't mint more API tokens. A failed login waits 750 ms. (Since then: failed logins wait 1 s, doubling up to 30 s; see Decision 25. The `Origin` may also be `http://` or `https://` plus the request's `Host` header, so the admin UI works at the address it was opened at, not only at `PK_PUBLIC_URL`.)
7. **Commands are serialised per device**, except `*.stream.start/stop`, which interleave (`02-protocol.md` §5). (Since then: every `screen.stream.*` and `camera.stream.*` command and `agent.update` skip the queue: `INTERLEAVING_COMMANDS` in `packages/protocol`, used by the controller's hub and the agents.) Unknown device → 404; bad params or a missing capability → 400 (`invalid_params` / `not_supported`); offline → 409 `device_offline`; no result → 504 `timeout`. Failures the agent reports return `200 { ok: false, error }`.
8. **`persist: true`** on `display.setBrightness` and `kiosk.loadUrl` also patches the stored config (and bumps its version) once the command succeeds.
9. **Config PATCH is an RFC 7396 merge patch** onto the stored full config. `null` resets a field to its default; the result must validate or nothing changes (400 `invalid_config`).
10. **Snapshots** (`screen.jpg`, `camera.jpg`) are cached for 2 s per device, source, camera and size, and concurrent requests share one capture. They are not written to the audit log, because Homey polls them.
11. **MJPEG**: all viewers of one device's screen, or of one camera, share one agent stream with the options of the first viewer. Keepalive every 5 s; the stream stops 5 s after the last viewer leaves. A viewer with more than 1 MB unsent is skipped for that frame.
12. **SSE ids** are `<epoch>-<seq>`, where the epoch changes on every restart. A `Last-Event-ID` from another epoch, or older than the 500-event buffer, gets an `event: resync` and the client should refetch. A comment heartbeat every 25 s keeps proxies from closing the stream.
13. **Android provisioning QR**: the Wi-Fi password is only put in the QR in the response, never stored or audited. The admin extras bundle carries `controllerUrl`, `enrollmentToken` and `name`. The signature checksum is read from the newest uploaded Android app, which `/agent/android/provision.apk` serves. Until one is uploaded that is a 404, and the UI warns that the code won't work. An app signed with another key than the last one is refused.
14. **New devices start with** `kiosk.url = <PK_PUBLIC_URL>/welcome` (a "panel ready" page) and `timezone = PK_TIMEZONE` (default UTC).
15. **Backups**: the controller writes a consistent `VACUUM INTO` copy to `/data/backups/` at start-up and daily, and keeps 7, because a file copy of a live WAL database can be torn.
16. **Releases publish a public image**, `ghcr.io/thomassidor/panelkeeper`, from version tags: a GitHub Actions release workflow builds it for amd64 and arm64. CI builds and smoke-tests the image on every push but doesn't publish it. For those who deploy their own builds, `pnpm deploy:controller` builds an image from any checkout and pushes it to a registry of your own, set in a gitignored `deploy/local.env` (`PK_DEPLOY_IMAGE`, `PK_CONTROLLER_URL`). The controller's host pulls the image itself, so the machine that builds it needs no login there. `/healthz` reports the `build`, which is how the command knows that the controller runs it.
17. ~~**Deviation:** the §7 integration test doesn't cover "OTA deployment queued while offline" yet.~~ Covered since OTA was built (`controller/test/updates.test.ts`).
18. **Enrollment tokens can be deleted** (added after M1), so a token that leaked can be cancelled before it expires. It is deleted outright, not marked revoked: the audit log keeps the record (`enrollment-token.delete`, with label and use count). Its `id` in the API is the SHA-256 hash it is stored under. The token is 256 random bits, so the hash reveals nothing, and no schema change was needed.
19. **An update is uploaded as one file**, `panelkeeper-<platform>-<version>.pkupdate`: one line of JSON (`{ panelkeeper: 1, platform, version, size, sha256, signature }`) and then the artifact. There is no separate signature to lose, and streaming the body to disk needs no multipart parser. `pnpm release:linux` writes it. Only the artifact is kept, in `<data>/artifacts`.
20. **Every installation has its own update key, and `PK_ARTIFACT_PUBLIC_KEY` is required.** `pnpm signing-key` makes the key pair: the private half stays in `secrets/signing.key` on the machine that builds releases, and the command prints the public half for the controller's settings. The controller doesn't start without a usable key, so an installation can't end up trusting someone else's. (Until the public release the public key was committed and was the default; anyone building from the repository would have had tablets trusting its author's key.)
21. **A deployment is** `pending` (the device is offline), `sent` (installing), `done`, `failed` or `cancelled`. A `hello` with the new version makes it `done`; `agent.updateFailed`, an error, or 15 minutes without either make it `failed`. A newer deployment to the same device replaces one that is still `pending`; one that is `sent` has to end first (409).
22. **Any signed version can be deployed, including an older one**, so a bad release can be undone by deploying the one before it. Only the admin may deploy an older one (Decision 29).
23. **Live video is RTSP, served by the controller itself** on `PK_RTSP_PORT` (8554 in the compose file; unset turns it off). The H.264 comes from the tablet, or ffmpeg in the image makes it of the camera's JPEGs at 10 fps; the controller passes it on as RTP packets over TCP. This replaces the go2rtc sidecar of the first plan: one container and no second set of credentials, for a few hundred lines of code. Homey only asks for an address, so the server behind it can still be swapped.
    - A camera runs only while someone watches; all viewers of a camera share it. At most 4 cameras are encoded here at once, two threads each.
    - The address contains a random ticket, valid for an hour to start watching, in place of a login. RTSP isn't encrypted, so anyone who can listen in on the LAN could see the video. The port must never be opened to the internet.
    - **`video.encoder` in a device's config says where to encode** (Homey's device settings have it too). With `auto`, a tablet that reports `camera.h264` does it, at 15 fps and about 2 Mbit/s. The controller then only cuts the stream into packets, without ffmpeg. If the tablet can't start, or sends no video for 8 s while starting, the controller encodes after all; `tablet` rules that out. A change counts from the next time someone starts watching.

24. **Person detection runs on the controller for tablets that can't do it** (December 2026). A device whose config names a camera in `detection`, with `where` "controller", or "auto" and no `camera.detect`, gets one shared JPEG stream of that camera (2 fps, 640 wide); the controller looks at it with the same code the Linux agent uses (`packages/detect`), and publishes `person` events as if the tablet had sent them. With `wakeScreen` it sends `display.setPower` when someone comes and, if it woke the screen, when they have gone. It starts and stops as devices connect and their config changes, and tries again 10 s after a stream ends by itself.
    - **The model is YOLOX-nano** (Megvii, Apache-2.0, 3.7 MB, committed in `packages/detect/model`), run by ONNX Runtime (`onnxruntime-node`, MIT) on one thread: about 20 ms a picture in the controller image on a desktop. It finds people among COCO's 80 kinds of things; nothing else is used. ffmpeg makes each picture the model's input, so no image library is needed. YOLOv8 was not used: it is AGPL.
    - **ONNX Runtime's Linux build sends usage data to Microsoft** (`mobile.events.data.microsoft.com`) unless `ORT_DISABLE_TELEMETRY` is set when it loads. `packages/detect` sets it before loading the library, and the image sets it too. In the image without it, the library starts its telemetry (its log says so); with it, it doesn't.
    - **The image keeps only ONNX Runtime's binaries for its own architecture**, Linux x64 or arm64 (about 46 MB); the package carries every platform's (300 MB).
    - Someone counts as gone after 10 s without a sighting (`goneAfterMs`), so a person the model misses in a picture or two, or who turns away for a moment, doesn't make Homey's motion sensor flicker. It was a minute at first, which kept the alarm on too long after people had left.

Recorded while preparing the public release (December 2026):

25. **Logins take turns.** The controller checks one admin password at a time; each wrong one holds the next login back for longer (1 s, doubling up to 30 s) until the right one is given, and more than 8 waiting logins, or more than 2 from one client address, are refused at once ("too many login attempts"), so one address can't keep the queue full and lock the admin out. Wrong logins are audited. It needs no client addresses, so it works the same with or without a reverse proxy, and parallel guesses can't use argon2 to run the controller out of memory.
26. **Only the admin can turn on remote commands or send `system.exec`.** `system.exec` can run anything on a tablet, so an API token (Homey's, or a script's) gets 403 `forbidden` for a config patch that turns `linux.execAllowed` or `linux.execAsRoot` on, and for the command itself. A token may still turn them off, and change other settings while they are on.
27. **`PK_TRUST_PROXY=true` takes client addresses from `X-Forwarded-For`**, for the audit log. It is off by default, because without a proxy that sets the header anyone could write their own address there. Turn it on only behind a reverse proxy.
28. **The admin UI follows `docs/design.md`** (December 2026): the teal header with the mark, the panel cards, the colours, and *panel* in place of *device* in its text (the API keeps `device`). Its fonts are served from `/ui/fonts/` and its mark and favicon from `/ui/mark.svg` and `/ui/mark-night.svg`; `/ui/` serves only the files `UI_FILES` lists. The login page sits on the brand teal, and `/welcome`, which a tablet shows, in the panels' night colours with large type.
29. **Only the admin can deploy an older version than a tablet runs** (December 2026), by `major.minor.patch`. An older release may bring back a hole a newer one closed, and on Linux its system files replace the tablet's, so an API token (Homey's, or a script's) gets 403 `forbidden`. Builds of the same version (`0.2.0-<commit>`) and versions that aren't `major.minor.patch` count as not older. The tablets don't refuse older updates themselves, so the admin can still undo a bad release (Decision 22).
30. **A device secret that passed argon2 is then known by its SHA-256 for an hour** (December 2026), so reconnects and update downloads skip the slow check. Device secrets are 32 random bytes, so a SHA-256 is as hard to guess. Secrets not yet known take turns: 4 checks at a time and 32 waiting, beyond which a device is told to try again (close code 1013, or 503 for a download) and reconnects with its usual backoff, not the 15 minutes of 4003. Without this, anyone who knew a device id could keep the controller busy hashing junk secrets.
31. **A panel's page has three tabs: Live, Settings and Activity** (December 2026). Before, one long page mixed what acts now with what is saved: the "Controls" card saved brightness, rotation and the start page, while "Settings" lacked them, and the event log, audit and JSON editor sat beside the live screen. Now everything saved is on Settings, and Live keeps only actions that aren't saved (`kiosk.loadUrl` and `display.setBrightness` without `persist`); the diagnostics are on Activity. The tab is the URL hash, so links and the back button work without a router change, and pictures stream only while Live is in front. Adding a panel became the Panels page's own action rather than a page of the navigation, and the UI says *setup code* for an enrollment token and *remove* for revoking a device; the API keeps its names.
32. **A panel's first tab is an Overview, and the controller remembers its recent events** (December 2026). Live grew by accretion: a status list that repeated the header's battery, quick actions of three unrelated kinds, a button per camera, and Reboot as prominent as Reload. The Overview is laid out by the questions people open a panel with: is it all right (one verdict line, then banners that say what to do), what does it show (one picture, of the screen or a camera), what does the screen do and do next (on/off, brightness for now, the schedule), and how is the tablet (a verdict per part). Rare and interrupting actions moved under **More**. To fill **Recently** when the page opens and to say when someone was last seen, the controller keeps each device's last 30 events in memory (`controller/src/recent.ts`), leaving out status reports, touches, people leaving and logs below `warn`, and the time of its last `person` arrival; `GET /devices/:id` returns both. They are not stored: after a restart the list starts empty, which is enough for a glance, and the audit log keeps what lasts. The tab's hash became `#overview`; `#live` still opens it.
33. **Remote touch is off until it is turned on** (December 2026), with a **Touch** switch above the live screen and another in its large view, and it is off again whenever the page opens. A click meant to focus the window or to look closer pressed whatever was under it on the panel, in a kitchen or a hallway where someone may be using it. It isn't remembered, so the next visit can't inherit it by surprise; turning it on is one click.
