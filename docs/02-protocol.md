# 02 — Agent ⇄ Controller protocol

`PROTOCOL_VERSION = 1`

Transport: a single WebSocket per device, opened **by the agent** to `wss://<controller>/agent/ws` (or `ws://` in dev mode). Text frames carry JSON messages; binary frames carry media (screen/camera frames).

Types and JSON Schemas live in `packages/protocol`. The Android agent mirrors them in Kotlin; a CI test validates Kotlin-serialised samples against the JSON Schemas.

Every JSON example in this document is checked by `packages/protocol/test/doc-examples.test.ts`. Each example is preceded by an `<!-- example: <schema> -->` comment naming the schema it must validate against. A JSON block without that comment fails the test.

## 1. Connection lifecycle

### 1.1 Enrollment (first boot only)
`POST /agent/enroll` (HTTP, not WS)

Request:
<!-- example: enroll-request -->
```json
{ "enrollmentToken": "pk_enr_3q9vX0", "platform": "linux",
  "hardware": { "manufacturer": "Dell Inc.", "model": "Venue 11 Pro 7130 MS", "serial": "ABC1234" },
  "agentVersion": "0.1.0", "name": "hallway" }
```
`platform` is `"linux"` or `"android"`. `hardware` fields are `null` when unknown. `name` is optional. Neither agent sends a `serial` yet, so it is always `null`: the Linux agent runs unprivileged and can't read the firmware's serial (root only), and the Android agent doesn't ask for it.

Response `201`:
<!-- example: enroll-response -->
```json
{ "deviceId": "dev_01JEX5Q4T8M2N6P0R3S7V9W1Y4", "deviceSecret": "q83vEi7wYc2kTn1sR0pLmA==",
  "artifactPublicKey": "ed25519:MCowBQYDK2VwAyEAAUY0V1ofT7rskgOFKwK0HYJTjjmWI1mJjqEox4ToO1E=",
  "wsUrl": "wss://panelkeeper.home.example/agent/ws" }
```
Errors: `401 invalid_token`, `410 token_expired_or_used`. Every non-2xx HTTP response from the controller has this body:
<!-- example: http-error -->
```json
{ "error": { "code": "token_expired_or_used", "message": "Enrollment token has expired" } }
```

### 1.2 Connect
The agent opens the WebSocket with header `Authorization: Bearer <deviceId>:<deviceSecret>`. First message from the agent must be `hello` within 5 s, otherwise the controller closes with code 4001.

### 1.3 Keepalive and reconnect
- WebSocket ping every 20 s from the controller; agent considered offline after 45 s without pong.
- The other way round, an agent that hears nothing from the controller (no ping, no message) for 45 s drops the connection and reconnects with backoff, so a controller that vanished without closing (a power cut, a changed route) is noticed in under a minute, not when TCP gives up.
- Agent reconnects with exponential backoff: 1 s, 2 s, 4 s … capped at 60 s, with ±20 % jitter.
- On reconnect the controller re-sends `config` and the agent sends a full `state`.

### Close codes
| Code | Meaning | Agent behaviour |
|---|---|---|
| 4001 | No/invalid hello | Reconnect with backoff |
| 4003 | Auth failed / device revoked | Stop reconnecting, say "Panel not registered", retry every 15 min |
| 4009 | Replaced by a newer connection for the same device | Do not reconnect from this connection |
| 4010 | Protocol version unsupported | Don't reconnect; say "Update required"; retry hourly |
| 1013 | Try again later: the controller is busy checking other devices (`03-controller.md` Decision 30) | Reconnect with backoff, like any other code |

Both agents say so on the panel's screen until the controller accepts them again: the Android agent covers the kiosk page with a status screen, the Linux agent shows its local status page in place of the configured one (`04-agent-linux.md` Part B). Other codes leave the page up while the agent reconnects.

The backoff starts over only once the controller has sent the agent a message, not when the socket opens: the controller accepts the upgrade before it closes with 1013 or 4001, so starting over on open would retry a busy controller every second.

## 2. Message envelope

```
{ "v": 1, "type": "<type>", "id": "<string, optional>", "ts": "2026-12-07T19:45:00.000Z", ... }
```

- `v` (protocol version), `type` and `ts` (sender's clock, ISO 8601 UTC) are required on every message.
- `id` is required on `cmd` (a ULID chosen by the controller) and on `result` (the `cmd` id it answers). Other messages may omit it.
- Receivers ignore unknown fields. Unknown capabilities, events and command names are allowed (see §8).
- **The examples below leave out `v` and `ts` for brevity.**

## 3. Agent → controller

### `hello`
<!-- example: agent-message -->
```json
{ "type": "hello", "deviceId": "dev_01JEX5Q4T8M2N6P0R3S7V9W1Y4", "agentVersion": "0.3.1", "protocol": 1,
  "platform": "linux", "os": "Ubuntu 24.04.1", "capabilities": ["display.brightness", "display.power",
  "kiosk", "screen.capture", "screen.stream", "camera", "device.reboot", "agent.update", "system.exec"],
  "cameras": [{ "id": "front", "label": "Integrated Webcam", "maxWidth": 1280 }],
  "display": { "width": 1920, "height": 1080 } }
```
Capabilities are reported only if they actually work on this device (e.g. no `camera` if no camera is detected). `cameras` is `[]` when there are none; `display` is `null` if unknown.

### `state` (full) and `state.patch` (partial)
Sent on connect (full), on any change (patch, debounced 250 ms), and as a full snapshot every 5 min.
<!-- example: agent-message -->
```json
{ "type": "state", "state": {
  "screen": { "on": true, "brightness": 70 },
  "kiosk": { "url": "https://my.homey.app/dashboard", "title": "Homey", "loaded": true, "lastError": null },
  "battery": { "level": 78, "charging": true, "health": "good", "temperatureC": 31.5 },
  "network": { "ip": "192.0.2.41", "ssid": "Example-Panels", "rssiDbm": -58 },
  "system": { "uptimeS": 86400, "cpuTempC": 44, "memFreeMb": 812, "storageFreeMb": 20431 },
  "configVersion": 12,
  "lastInteractionAt": "2026-12-07T19:40:12Z" } }
```
Unknown values are `null`, never omitted in a full `state`.

A `state.patch` carries any subset of the sections, and any subset of the fields inside a section. The receiver deep-merges it into the last full state. `null` sets a value to unknown; it does **not** delete it (so this is not RFC 7396 merge-patch).
<!-- example: agent-message -->
```json
{ "type": "state.patch", "state": { "screen": { "brightness": 40 }, "lastInteractionAt": "2026-12-07T19:41:02Z" } }
```

### `result`
Reply to a `cmd`.
<!-- example: agent-message -->
```json
{ "type": "result", "id": "01JEX5R0A1B2C3D4E5F6G7H8J9", "ok": true, "data": { } }
{ "type": "result", "id": "01JEX5R0A1B2C3D4E5F6G7H8J9", "ok": false, "error": { "code": "not_supported", "message": "No camera on this device" } }
```
Error codes: `not_supported`, `invalid_params`, `busy`, `failed`, `forbidden`, `timeout`.

### `event`
<!-- example: agent-message -->
```json
{ "type": "event", "event": "kiosk.error", "data": { "url": "https://my.homey.app/dashboard", "message": "net::ERR_NAME_NOT_RESOLVED" } }
```
Known events and their `data`:

| `event` | `data` |
|---|---|
| `touch` | `{}` |
| `kiosk.error` | `{ url: string \| null, message }` |
| `kiosk.loaded` | `{ url, title: string \| null }` |
| `person` | `{ cameraId, present, score }`: someone came into view of the watched camera (`present: true`), or nobody has been seen for 10 seconds (`false`). `score` (0–1) is how sure the last sighting was. Only with `camera.detect`, while `detection.cameraId` names a camera |
| `agent.updating` | `{ version }` |
| `agent.updateFailed` | `{ version, error }`: an update was refused, or undone after it was installed (§7) |
| `agent.log` | `{ level: "debug" \| "info" \| "warn" \| "error", message }` |

`touch` is throttled to max one per 10 s (used by Homey as "someone is using the panel").

### `config.applied`
<!-- example: agent-message -->
```json
{ "type": "config.applied", "configVersion": 12, "ok": true, "errors": [] }
```
On failure `ok` is `false` and each entry of `errors` is `{ "path": "/display/schedule/0/from", "message": "…" }` (a JSON Pointer into the config).

## 4. Controller → agent

### `config`
Full desired config; the agent applies idempotently and persists it locally so it can boot into the right state while offline. The controller always sends the complete object (defaults merged in), so every field is present.
<!-- example: controller-message -->
```json
{ "type": "config", "configVersion": 12, "config": {
  "name": "hallway",
  "kiosk": { "url": "https://my.homey.app/dashboard", "reloadOnErrorS": 30, "zoom": 1.0,
             "userAgentSuffix": "Panelkeeper/0.3" },
  "display": { "brightness": 70, "screenTimeoutS": 0,
               "schedule": [ { "from": "23:00", "to": "06:30", "brightness": 5 } ],
               "wakeOnTouch": true, "offMode": "black" },
  "video": { "encoder": "auto" },
  "detection": { "cameraId": null, "where": "auto", "wakeScreen": false },
  "cameras": { "video0": { "rotation": "180" } },
  "timezone": "Europe/Berlin",
  "updates": { "osWindow": { "from": "03:00", "to": "05:00" } },
  "android": { "hiddenPackages": ["com.samsung.android.bixby.agent"], "statusBar": false,
               "maintenancePin": null, "rotation": "auto" },
  "linux": { "execAllowed": false, "execAsRoot": false, "rotation": "normal", "chargeLimit": 80 },
  "telemetryIntervalS": 300 } }
```
Platform sections are ignored by agents on the other platform.

| Field | Meaning | Default |
|---|---|---|
| `kiosk.reloadOnErrorS` | Seconds before a page that failed to load is tried again, at most 86400 (a day) | `30` |
| `display.screenTimeoutS` | Seconds without a touch before the screen turns off, `0` = never, at most 86400 | `0` |
| `telemetryIntervalS` | Seconds between status reports, 10–86400 | `300` |
| `display.offMode` | `"black"`: brightness 0 + black overlay, touch wakes it. `"off"`: panel truly off (Android `lockNow()`), touch may not wake it | `"black"` |
| `display.schedule[]` | Local-time windows (`HH:MM`, may cross midnight) with a brightness | `[]` |
| `video.encoder` | Where live video becomes H.264: `"auto"` (the tablet if it has `camera.h264`, otherwise the controller), `"tablet"` or `"controller"`. For the controller; agents ignore it | `"auto"` |
| `detection.cameraId` | The camera to watch for people, or `null` for none. The camera stays on while it is watched | `null` |
| `detection.where` | Where pictures are looked at: `"auto"` (the tablet if it has `camera.detect`, otherwise the controller), `"tablet"` or `"controller"`. The agent watches only if this is `"tablet"`, or `"auto"` and it has `camera.detect` | `"auto"` |
| `detection.wakeScreen` | Turn the screen on when someone comes, and off again when they have gone if this is what turned it on. Whoever watches does it: the agent itself (only the Linux agent has `camera.detect`), or the controller with `display.setPower` (`03-controller.md` Decision 24) | `false` |
| `cameras.<id>.rotation` | Optional. Turns that camera's picture clockwise: `"normal"`, `"90"`, `"180"`, `"270"`, for pictures, video and person detection alike. `<id>` is the camera's id in `hello.cameras`; a camera that isn't listed isn't turned | `{}` |
| `android.maintenancePin` | Hash of the maintenance PIN, never plaintext. `null` disables the tap-gesture exit | `null` |
| `android.rotation` | Optional. `"auto"` (the tablet's own auto-rotate setting, also when missing), or locked: `"normal"`, `"90"`, `"180"`, `"270"` | `"auto"` |
| `linux.execAsRoot` | Run `system.exec` as root, through `sudo` and `systemd-run` (`04-agent-linux.md` Decision 29); needs a sudoers entry the owner adds | `false` |
| `linux.rotation` | `"normal"`, `"90"`, `"180"`, `"270"`. No `"auto"`: the Linux agent ignores the accelerometer | `"normal"` |
| `linux.chargeLimit` | Battery charge threshold, 50–100 %, if the hardware supports it | `80` |

All defaults are in `DEFAULT_CONFIG` in `packages/protocol`.

### `cmd`
<!-- example: controller-message -->
```json
{ "type": "cmd", "id": "01JEX5R0A1B2C3D4E5F6G7H8J9", "name": "display.setBrightness", "params": { "value": 40 }, "timeoutMs": 10000 }
```

### `stream.keepalive`
Sent every 5 s for each active stream while it has viewers (§5 rules).
<!-- example: controller-message -->
```json
{ "type": "stream.keepalive", "streamId": "S7QK2M4X9TB1VZ3E" }
```

## 5. Command catalogue

| Name | Params | Result `data` | Capability |
|---|---|---|---|
| `display.setBrightness` | `{ value: 0–100, persist?: bool }` | `{ value }` | `display.brightness` |
| `display.setPower` | `{ on: bool }` | `{ on }` | `display.power` |
| `kiosk.loadUrl` | `{ url, persist?: bool }` | `{ url }` | `kiosk` |
| `kiosk.reload` | `{ hard?: bool }` | `{}` | `kiosk` |
| `kiosk.clearCache` | `{}` | `{}` | `kiosk` |
| `kiosk.maintenance` | `{ minutes: 1–60 }` | `{ until }` (ISO time) | `kiosk.maintenance` (Android) |
| `screen.capture` | `{ maxWidth?: int, quality?: 1–100 }` | `{ mediaId }` + binary frame | `screen.capture` |
| `screen.stream.start` | `{ streamId, fps: 1–15, maxWidth?, quality? }` | `{ streamId }` | `screen.stream` |
| `screen.stream.stop` | `{ streamId }` | `{}` | `screen.stream` |
| `camera.snapshot` | `{ cameraId?, maxWidth?, quality? }` | `{ mediaId }` + binary frame | `camera` |
| `camera.stream.start` | `{ streamId, cameraId?, codec?: "jpeg" \| "h264", fps: 1–15, maxWidth?, quality? }` | `{ streamId }` | `camera` |
| `camera.stream.stop` | `{ streamId }` | `{}` | `camera` |
| `device.reboot` | `{}` | `{}` (sent before reboot) | `device.reboot` |
| `agent.update` | `{ version, url, sha256 (hex), signature (base64) }` | `{ version }` | `agent.update` |
| `agent.restart` | `{}` | `{}` | always |
| `logs.tail` | `{ lines: 1–1000 }` | `{ lines: string[] }` | always |
| `input.touch` | `{ action: "down" \| "move" \| "up", x: 0–1, y: 0–1 }` | `{}` | `input` |
| `input.key` | `{ key }` (`Enter`, `Backspace`, `Delete`, `Tab`, `Escape`, `ArrowLeft`, `ArrowRight`, `ArrowUp`, `ArrowDown`, `Home`, `End`, `PageUp`, `PageDown`) or `{ text: 1–1000 chars }` | `{}` | `input` |
| `system.exec` | `{ cmd: string[], timeoutMs }` | `{ exitCode, stdout, stderr }` (each the last 64 KB; `exitCode` is `null` if the agent killed the command, and `stderr` then ends with why: `[killed after <timeoutMs> ms]` at the timeout, `[stopped: more than 256 KB of output]` when it wrote that much to one stream) | `system.exec` (Linux agent, always reported; answers `forbidden` unless config `linux.execAllowed`) |

Rules:
- Unknown command → `not_supported`. Params that don't match the catalogue → `invalid_params`.
- The controller never sends a command whose capability the device didn't report.
- Commands are processed sequentially per device, except stream start/stop and `agent.update`, which may interleave: controller and agent run them as they arrive, outside the queue (`INTERLEAVING_COMMANDS` in `packages/protocol`).
- `input.touch` is one finger, as a fraction of the screen picture (`screen.capture`), so the controller needs to know nothing of the panel's size, rotation or zoom. A touch is a `down`, any `move`s, then an `up`, sent in order. `input.key` presses a named key, or types `text` into whatever has focus. Both act on the kiosk page only.
- `codec` is `jpeg` unless given. `h264` needs the capability `camera.h264`, for which a device needs a hardware encoder; `quality` then means nothing. A device may be asked for both kinds from one camera at once.
- The agent auto-stops a stream if the controller hasn't sent `stream.keepalive { streamId }` for 15 s (prevents orphaned camera use).
- `streamId` (chosen by the controller) and `mediaId` (chosen by the agent) are 1–16 characters from `[0-9A-Za-z_-]`, because they travel in the 16-byte field of binary frames (§6).
- For `screen.capture` and `camera.snapshot` the agent sends the binary frame **before** the `result`, so the controller already has the image when the result arrives.

## 6. Binary media frames

Every binary WebSocket frame:

```
byte 0      : frame kind  (1 = screen, 2 = camera)
bytes 1–16  : streamId or mediaId (ASCII, right-padded with 0x00)
bytes 17–24 : capture timestamp, uint64 BE, ms since epoch
bytes 25–   : payload: a JPEG, or one picture of H.264 in a stream that was started with that codec
```

- Agents must drop frames (not queue them) when the socket's buffered amount exceeds 1 MB — latest frame wins.
- H.264 is a byte stream with start codes (Annex B), one picture per frame, without B-frames. The first picture is a keyframe, and there is another at least every 2 s; each comes with its SPS and PPS. The limit is 256 KB instead of 1 MB, and after dropping a picture the agent drops everything up to the next keyframe.
- Default stream settings: 5 fps, maxWidth 1280, quality 70.

## 7. OTA update flow

1. Controller sends `agent.update` with an artifact URL on the controller, `sha256` and Ed25519 `signature` over the sha256 (its 32 bytes, not the hex).
2. Agent emits `event agent.updating`, downloads with its device credentials, verifies the hash, and answers with the `result`. The signature is checked where the update is installed.
3. Linux: a root-owned updater verifies the signature, unpacks to `/opt/panelkeeper/releases/<version>`, installs the system files in it, atomically swaps the `current` symlink and restarts the agent. If the controller doesn't accept the new version's connection within 60 s, or a restarted kiosk doesn't stay up, it puts everything back and the old version sends `event agent.updateFailed` (`04-agent-linux.md` Decision 18).
   Android: installs via `PackageInstaller` session (silent as device owner); the app restarts itself on `MY_PACKAGE_REPLACED`. Android checks the APK's certificate instead of the agent checking the signature, and refusals come back as `event agent.updateFailed` with Android's reason. There is no rollback (`05-agent-android.md` Decisions 14–15).
4. Result: the new agent's `hello.agentVersion` confirms success; the controller marks the deployment done.

## 8. Versioning

- `v` in every message = `PROTOCOL_VERSION`. Additive changes (new optional fields, new commands, new events, new capabilities) don't bump it.
- The controller accepts the protocol versions in `SUPPORTED_PROTOCOL_VERSIONS` (`packages/protocol/src/version.ts`). Only version 1 exists so far, so that is the only one. When a version 2 comes, the plan is to accept the previous version too, so tablets can be updated one at a time.
- So receivers must tolerate unknown fields, capabilities, event names and command names. Enumerations that are closed (`platform`, `result.error.code`, frame kind) only change with a version bump.

### Decisions

Recorded during M0 (December 2026):

1. **Media ids are 16 characters, not ULIDs.** §6 fixes the id field at 16 bytes but a ULID is 26 characters. Since nothing shipped yet, the ids got shorter instead of the header growing: `streamId`/`mediaId` are 1–16 chars of `[0-9A-Za-z_-]` (the protocol package generates 16 random Crockford base32 chars). `cmd.id` stays a ULID.
2. **`stream.keepalive` is a controller → agent message** with `{ streamId }`. It was referenced in §5 but not defined.
3. **`kiosk.maintenance` is in the catalogue** with capability `kiosk.maintenance`, as described in `05-agent-android.md`.
4. **Config fields mentioned in other docs are part of the schema:** `display.offMode`, `android.maintenancePin`, `linux.execAsRoot`, `linux.rotation`, `linux.chargeLimit`.
5. **`state.patch` shape:** `{ state: <partial> }`, deep-merged, with `null` meaning unknown rather than delete.
6. **Binary frame before `result`** for one-shot captures, so the controller can resolve the request as soon as the result arrives.
7. **Envelope:** `v`, `type`, `ts` are required everywhere; `id` is required on `cmd`/`result`. Doc examples omit `v`/`ts` and the doc test adds them.
8. **HTTP errors** use `{ error: { code, message } }`, matching `result.error`. The controller REST API (03) uses the same shape.
9. **`config.applied.errors[]`** are `{ path, message }` objects (JSON Pointer path), so the admin UI can point at the bad field.
10. **Open vs. closed sets:** capabilities, event names and command names are open strings (additive changes must not break older receivers); `platform` and `result.error.code` are closed enums.
11. **Schemas are written once in TypeBox** (`packages/protocol/src/schemas`). The TypeScript types come from them, and `pnpm gen:schemas` writes the JSON Schema files to `packages/protocol/schemas/` (committed, for the Android CI test). A test fails if the committed files are stale.
12. **`agent.update` answers once the update is downloaded**, before it is installed, and doesn't wait behind other commands. What happens next shows in the next `hello.agentVersion` (it worked) or `agent.updateFailed` (it didn't). Both are additive, so `PROTOCOL_VERSION` stays 1.
13. **H.264 uses the camera frame kind** (December 2026). The controller knows from the `streamId` what it asked for, so there is no new frame kind, which would have meant a new `PROTOCOL_VERSION`. Older agents never see `codec`, as they don't report `camera.h264`. `video` is optional in the config schema, so that a new agent accepts the config of an older controller.
14. **Person detection is additive** (December 2026): capability `camera.detect`, event `person`, optional config section `detection`. Agents without the capability never see a reason to watch, and the controller watches for them when `where` allows it, so `PROTOCOL_VERSION` stays. The event says when someone comes and goes rather than every sighting, so Homey gets two events per visit, not two a second.
15. **Rotation is per platform: `linux.rotation` and `android.rotation`** (December 2026). Both
    mean the same thing: the picture turned that many degrees clockwise on the panel, from the
    way the panel was made (its natural orientation). `android.rotation` was added later, so it
    stays a separate field rather than moving `linux.rotation` to `display`, which would break
    agents already installed. It is additive (older Android agents ignore it), so
    `PROTOCOL_VERSION` stays 1. Android also has `"auto"`, its default, which leaves rotation to
    the tablet as before. The field is optional in the schema (missing = `"auto"`): when it
    was first required, a new Linux agent rejected every config from a controller that predated
    it. Fields added later must be optional for that reason, even though the controller always
    sends them.

16. **Cameras turn on their own, by id** (December 2026): `cameras.<id>.rotation`, not a rotation that follows the screen. A camera can sit in the tablet at any angle: on the tested Dell Venue 11 Pro, hung upside down with `linux.rotation` "180", the front camera's picture is already upright, so following the screen would turn it over. The agent turns the picture where it is made, so the controller, Homey and person detection all get it upright, and the controller doesn't need to know. A map by id rather than a single value, because front and rear cameras can sit differently. Additive and optional, so `PROTOCOL_VERSION` stays 1; an older agent ignores the section. (Since then: on that tablet, hung Windows-logo-up with `linux.rotation` "180", the front camera turned out to need `rotation` 180 as well ([hardware.md](hardware.md)); the example was wrong, but the reason stands, since cameras don't always sit like the screen, and front and rear can differ.)
17. **Remote touch and keys act on the kiosk page** (December 2026): capability `input`, commands `input.touch` and `input.key`. Each agent gives them to its own kiosk: the Linux agent through Chrome's DevTools connection (`Input.dispatchTouchEvent`, `Input.dispatchKeyEvent`, `Input.insertText`), the Android agent to the kiosk window. So neither needs a virtual input device or an accessibility service, and nothing outside the kiosk can be touched (Android Settings in maintenance mode, for one). Points are fractions of the screen picture, because that is what the admin sees and clicks. One finger only. Text is typed as text, not as key presses, so any character works. Additive, so `PROTOCOL_VERSION` stays 1. The controller audits where each touch starts and which key is pressed, but never the text, which may be a password.
18. **Kiosk addresses are http, https or `about:blank`** (December 2026), in `kiosk.url` and `kiosk.loadUrl`. A `javascript:` address would run in the page the tablet shows (a dashboard with its own login), and `file:` or `data:` would open what the kiosk isn't meant to show, so an API token could do more than choose the page. The schema refuses the rest, so the controller answers 400 and agents refuse them too; the Android agent already did. No `PROTOCOL_VERSION` bump: no agent showed those addresses on purpose.
19. **Timings in seconds stop at a day** (December 2026): `kiosk.reloadOnErrorS`, `display.screenTimeoutS` and `telemetryIntervalS` are at most 86400. Node runs a timer longer than 2³¹ ms after 1 ms, so a huge value made the agent read its sensors, or reload a failing page, in a tight loop. Tightening an enum or range like this is safe because an agent answers a `config` it can't validate with `config.applied` `ok: false` and the paths, rather than dropping it (before, that only happened when the config parsed but its time zone was unknown).
