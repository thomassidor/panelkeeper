# 02 — Agent ⇄ Controller protocol

`PROTOCOL_VERSION = 1`

Transport: one WebSocket per device, opened **by the agent** to `wss://<controller>/agent/ws` (`ws://` in development). Text frames carry JSON messages; binary frames carry media (screen and camera frames).

Types and JSON Schemas live in `packages/protocol`. The Android agent mirrors them in Kotlin; a CI test validates Kotlin-serialised samples against the JSON Schemas.

Every JSON example in this document is checked by `packages/protocol/test/doc-examples.test.ts`. Each example follows an `<!-- example: <schema> -->` comment naming the schema it must validate against; a JSON block without one fails the test.

## 1. Connection lifecycle

```mermaid
sequenceDiagram
    participant A as Agent
    participant C as Controller
    Note over A,C: First boot only
    A->>C: POST /agent/enroll { enrollmentToken, platform, hardware }
    C-->>A: 201 { deviceId, deviceSecret, wsUrl }
    Note over A,C: Every connect
    A->>C: WebSocket upgrade, Authorization: Bearer deviceId:deviceSecret
    A->>C: hello (within 5 s)
    A->>C: state (full)
    C->>A: config
    A->>C: config.applied
    loop While connected
        C->>A: cmd
        A->>C: result
        A-->>C: state.patch, event
        C->>A: config (when it changes)
    end
```

### 1.1 Enrollment (first boot only)
`POST /agent/enroll` (HTTP, not WebSocket)

Request:
<!-- example: enroll-request -->
```json
{ "enrollmentToken": "pk_enr_3q9vX0", "platform": "linux",
  "hardware": { "manufacturer": "Dell Inc.", "model": "Venue 11 Pro 7130 MS", "serial": "ABC1234" },
  "agentVersion": "0.1.0", "name": "hallway" }
```
`platform` is `"linux"` or `"android"`. `hardware` fields are `null` when unknown. `name` is optional. Neither agent sends a `serial`, so it is always `null`: the Linux agent runs unprivileged and the firmware's serial is readable by root only, and the Android agent doesn't ask for it.

Response `201`:
<!-- example: enroll-response -->
```json
{ "deviceId": "dev_01JEX5Q4T8M2N6P0R3S7V9W1Y4", "deviceSecret": "q83vEi7wYc2kTn1sR0pLmA==",
  "artifactPublicKey": "ed25519:MCowBQYDK2VwAyEAAUY0V1ofT7rskgOFKwK0HYJTjjmWI1mJjqEox4ToO1E=",
  "wsUrl": "wss://panelkeeper.home.example/agent/ws" }
```
Neither agent uses `artifactPublicKey`: Linux tablets get the key from the installer, Android ones rely on the APK's signature (§7).

Errors: `400 invalid_request` (the body doesn't match the schema), `401 invalid_token` (unknown token, or a token for the other platform), `410 token_expired_or_used`, `409 no_signing_key` (the controller has no update key any more). Every non-2xx HTTP response from the controller has this body:
<!-- example: http-error -->
```json
{ "error": { "code": "token_expired_or_used", "message": "Enrollment token has expired" } }
```

### 1.2 Connect
The agent opens the WebSocket with the header `Authorization: Bearer <deviceId>:<deviceSecret>`. Its first message is `hello`, within 5 s, or the controller closes with code 4001. On every connect the agent sends a full `state` after `hello`, and the controller sends `config`.

### 1.3 Keepalive and reconnect
- The controller pings every 20 s and drops an agent that hasn't answered for 45 s.
- An agent notices a controller that vanished without closing (a power cut, a changed route) in under a minute rather than when TCP gives up. The Linux agent and the simulator (`packages/agent-core`) reconnect after 45 s without any ping or message; the Android agent pings every 20 s itself (OkHttp) and reconnects when a pong doesn't come back.
- Reconnects use exponential backoff: 1 s, 2 s, 4 s … up to 60 s, with ±20 % jitter. The backoff starts over only once the controller has sent the agent a message, not when the socket opens: the controller accepts the upgrade before it closes with 1013 or 4001, so starting over on open would retry a busy controller every second.

### Close codes
| Code | Meaning | Agent behaviour |
|---|---|---|
| 4001 | No or invalid `hello` | Reconnect with backoff |
| 4003 | Auth failed or device revoked | Stop; say "Panel not registered"; retry every 15 min |
| 4009 | Replaced by a newer connection for the same device | Don't reconnect from this connection |
| 4010 | Protocol version unsupported | Stop; say "Update required"; retry hourly |
| 1013 | Try again later: the controller is busy checking other devices (`03-controller.md` Decision 30) | Reconnect with backoff |

For 4003 and 4010 both agents say so on the panel until the controller accepts them again: the Android agent covers the kiosk page with a status screen, the Linux agent shows its local status page instead of the configured one (`04-agent-linux.md` Part B). Other codes leave the page up while the agent reconnects.

## 2. Message envelope

```
{ "v": 1, "type": "<type>", "id": "<string, optional>", "ts": "2026-12-07T19:45:00.000Z", ... }
```

- `v` (protocol version), `type` and `ts` (sender's clock, ISO 8601 UTC) are on every message.
- `id` is on `cmd` (a ULID chosen by the controller) and on `result` (the id of the `cmd` it answers). Other messages may leave it out.
- Receivers ignore unknown fields, with one exception: `input.key` params allow no other fields. Unknown capabilities, events and command names are allowed (§8).
- **The examples below leave out `v` and `ts`.**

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
An agent reports only the capabilities that work on this device (no `camera` without a camera). `cameras` is `[]` when there are none; `display` is `null` if unknown. The capabilities there are: `KNOWN_CAPABILITIES` in `packages/protocol/src/schemas/common.ts`.

### `state` (full) and `state.patch` (partial)
A full `state` on connect and every 5 min; a `state.patch` on any change, debounced 250 ms.
<!-- example: agent-message -->
```json
{ "type": "state", "state": {
  "screen": { "on": true, "brightness": 70, "lightLux": 140 },
  "kiosk": { "url": "https://my.homey.app/dashboard", "title": "Homey", "loaded": true, "lastError": null },
  "battery": { "level": 78, "charging": true, "health": "good", "temperatureC": 31.5 },
  "network": { "ip": "192.0.2.41", "ssid": "Example-Panels", "rssiDbm": -58 },
  "system": { "uptimeS": 86400, "cpuTempC": 44, "memFreeMb": 812, "storageFreeMb": 20431 },
  "configVersion": 12,
  "lastInteractionAt": "2026-12-07T19:40:12Z" } }
```
Unknown values are `null`, never left out of a full `state`. `screen.lightLux` is the light that falls on the tablet, `null` without a sensor (Decision 20).

A `state.patch` carries any subset of the sections, and any subset of the fields in a section. The receiver deep-merges it into the last full state. `null` sets a value to unknown; it does **not** delete it (so this is not RFC 7396 merge-patch).
<!-- example: agent-message -->
```json
{ "type": "state.patch", "state": { "screen": { "brightness": 40 }, "lastInteractionAt": "2026-12-07T19:41:02Z" } }
```

### `result`
The answer to a `cmd`.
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
| `touch` | `{}`: someone touched the panel (Homey's "someone is using the panel"). At most one per 10 s |
| `kiosk.error` | `{ url: string \| null, message }` |
| `kiosk.loaded` | `{ url, title: string \| null }` |
| `person` | `{ cameraId, present, score }`: someone came into view of the watched camera (`present: true`), or nobody has been seen for 10 s, or the watching stopped (`false`). `score` (0–1) is how sure the last sighting was. Only with `camera.detect`, while `detection.cameraId` names a camera and `detection.where` isn't `"controller"` |
| `agent.updating` | `{ version }` |
| `agent.updateFailed` | `{ version, error }`: an update was refused, or undone after it was installed (§7) |
| `agent.log` | `{ level: "debug" \| "info" \| "warn" \| "error", message }`. The controller and admin UI handle it, but no agent sends it yet |

### `config.applied`
<!-- example: agent-message -->
```json
{ "type": "config.applied", "configVersion": 12, "ok": true, "errors": [] }
```
On failure `ok` is `false` and each entry of `errors` is `{ "path": "/display/schedule/0/from", "message": "…" }` (a JSON Pointer into the config). An agent answers a config it can't validate this way too, rather than dropping it.

## 4. Controller → agent

### `config`
The full desired config. The agent applies it idempotently and keeps it, so it boots into the right state while offline. The controller always sends the complete object with defaults merged in.
<!-- example: controller-message -->
```json
{ "type": "config", "configVersion": 12, "config": {
  "name": "hallway",
  "kiosk": { "url": "https://my.homey.app/dashboard", "reloadOnErrorS": 30, "zoom": 1.0,
             "userAgentSuffix": "Panelkeeper" },
  "display": { "brightness": 70, "screenTimeoutS": 0,
               "schedule": [ { "from": "23:00", "to": "06:30", "brightness": 5 } ],
               "wakeOnTouch": true, "offMode": "black",
               "sun": { "follow": true, "darkBrightness": 30 },
               "light": { "follow": true, "darkLux": 2, "brightLux": 47 } },
  "video": { "encoder": "auto" },
  "detection": { "cameraId": null, "where": "auto", "wakeScreen": false },
  "cameras": { "video0": { "rotation": "180" } },
  "timezone": "Europe/Berlin",
  "location": { "latitude": 52.5, "longitude": 13.4 },
  "updates": { "osWindow": { "from": "03:00", "to": "05:00" } },
  "android": { "hiddenPackages": ["com.samsung.android.bixby.agent"], "statusBar": false,
               "maintenancePin": null, "rotation": "auto" },
  "linux": { "execAllowed": false, "execAsRoot": false, "rotation": "normal", "chargeLimit": 80 },
  "telemetryIntervalS": 300 } }
```
Agents ignore the other platform's section.

| Field | Meaning | Default |
|---|---|---|
| `name` | The panel's name | see below |
| `kiosk.url` | The page the kiosk shows: `http:`, `https:` or `about:blank` (Decision 18) | see below |
| `kiosk.reloadOnErrorS` | Seconds before a page that failed to load is tried again, `0` = never, at most 86400 | `30` |
| `kiosk.zoom` | Page zoom, 0.25–5 | `1` |
| `kiosk.userAgentSuffix` | Added to the browser's user agent, after a space | `"Panelkeeper"` |
| `display.brightness` | Brightness outside the schedule, 0–100; with `display.sun.follow`, the one in daylight | `70` |
| `display.screenTimeoutS` | Seconds without a touch before the screen turns off, `0` = never, at most 86400 | `0` |
| `display.schedule[]` | Local-time windows (`HH:MM`, may cross midnight), each with a brightness. They go before the sun | `[]` |
| `display.sun.follow` | Outside the schedule, fade to `display.sun.darkBrightness` as the sun sets and back as it rises. Needs `location` and an agent with the capability `display.sun` (Decision 21) | `false` |
| `display.sun.darkBrightness` | Brightness when it is dark outside, 0–100 | `30` |
| `display.light.follow` | While the sun is followed, go up to 20 points brighter or darker with the light in the room. Needs both readings below and an agent with the capability `display.light` (Decision 22) | `false` |
| `display.light.darkLux`, `display.light.brightLux` | What this tablet's sensor reads (`screen.lightLux`) with the lights off and on, or `null` | `null` |
| `display.wakeOnTouch` | A touch turns a screen that is off back on | `true` |
| `display.offMode` | `"black"`: brightness 0 and a black overlay, touch wakes it. `"off"`: the panel truly off (Android `lockNow()`), touch may not wake it | `"black"` |
| `video.encoder` | Where live video becomes H.264: `"auto"` (the tablet if it has `camera.h264`, otherwise the controller), `"tablet"` or `"controller"`. For the controller; agents ignore it | `"auto"` |
| `detection.cameraId` | The camera to watch for people, or `null` for none. The camera stays on while it is watched | `null` |
| `detection.where` | Where pictures are looked at: `"auto"` (the tablet if it has `camera.detect`, otherwise the controller), `"tablet"` or `"controller"`. The agent watches only if this is `"tablet"`, or `"auto"` and it has `camera.detect` | `"auto"` |
| `detection.wakeScreen` | Turn the screen on when someone comes, and off again when they have gone if this is what turned it on. Whoever watches does it: the agent itself (only the Linux agent has `camera.detect`), or the controller with `display.setPower` (`03-controller.md` Decision 24) | `false` |
| `cameras.<id>.rotation` | Turns that camera's picture clockwise: `"normal"`, `"90"`, `"180"`, `"270"`, for pictures, video and person detection alike. `<id>` is the camera's id in `hello.cameras`; a camera that isn't listed isn't turned | `{}` |
| `timezone` | IANA time zone for the schedule | see below |
| `location` | Where the panel is, `{ latitude, longitude }` in degrees, or `null`. For the sun; one decimal is enough | see below |
| `updates.osWindow` | Local-time window (`from`, `to`) for system updates. Android only; Linux tablets install security updates nightly and reboot at 03:30 if one needs it | `03:00`–`05:00` |
| `android.hiddenPackages` | Apps the device owner hides | `[]` |
| `android.statusBar` | Show Android's status bar (time, battery, connection) above the page. It can't be pulled down | `false` |
| `android.maintenancePin` | Hash of the maintenance PIN, never plaintext. `null` turns off the corner-tap exit | `null` |
| `android.rotation` | `"auto"` (the tablet's own auto-rotate setting, also when missing), or locked: `"normal"`, `"90"`, `"180"`, `"270"` | `"auto"` |
| `linux.execAllowed` | Allow `system.exec` | `false` |
| `linux.execAsRoot` | Run `system.exec` as root, through `sudo` and `systemd-run` (`04-agent-linux.md` Decision 29); needs a sudoers entry the owner adds | `false` |
| `linux.rotation` | `"normal"`, `"90"`, `"180"`, `"270"`. No `"auto"`: the Linux agent ignores the accelerometer | `"normal"` |
| `linux.chargeLimit` | Battery charge threshold, 50–100 %, written only where the kernel offers `charge_control_end_threshold` | `80` |
| `telemetryIntervalS` | Seconds between readings of the battery, network and system values, 10–86400 | `300` |

The defaults are `DEFAULT_CONFIG` in `packages/protocol`, except four that enrollment sets: `name` (the name in the request, else the setup code's label), `timezone` (the controller's `PK_TIMEZONE`), `location` (its `PK_LOCATION`, else `null`) and `kiosk.url` (the controller's `<PK_PUBLIC_URL>/welcome` page).

### `cmd`
<!-- example: controller-message -->
```json
{ "type": "cmd", "id": "01JEX5R0A1B2C3D4E5F6G7H8J9", "name": "display.setBrightness", "params": { "value": 40 }, "timeoutMs": 10000 }
```

### `stream.keepalive`
Sent every 5 s for each stream while it has viewers (§5).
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
| `device.reboot` | `{}` | `{}` (sent before rebooting) | `device.reboot` |
| `agent.update` | `{ version, url, sha256 (hex), signature (base64) }` | `{ version }` | `agent.update` |
| `agent.restart` | `{}` | `{}` | always |
| `logs.tail` | `{ lines: 1–1000 }` | `{ lines: string[] }` | always |
| `input.touch` | `{ action: "down" \| "move" \| "up", x: 0–1, y: 0–1 }` | `{}` | `input` |
| `input.key` | `{ key }` (`Enter`, `Backspace`, `Delete`, `Tab`, `Escape`, `ArrowLeft`, `ArrowRight`, `ArrowUp`, `ArrowDown`, `Home`, `End`, `PageUp`, `PageDown`) or `{ text: 1–1000 chars }` | `{}` | `input` |
| `system.exec` | `{ cmd: string[], timeoutMs: 1–600000 }` | `{ exitCode, stdout, stderr }` (each the last 64 KB; `exitCode` is `null` if the agent killed the command, and `stderr` then ends with why: `[killed after <timeoutMs> ms]` at the timeout, `[stopped: more than 256 KB of output]` when it wrote that much to one stream) | `system.exec` (Linux agent, always reported; answers `forbidden` unless config `linux.execAllowed`) |

Rules:
- Unknown command → `not_supported`. Params that don't match the catalogue → `invalid_params`.
- The controller never sends a command whose capability the device didn't report.
- Commands run one at a time per device, except stream start/stop and `agent.update`, which controller and agent run as they arrive, outside the queue (`INTERLEAVING_COMMANDS` in `packages/protocol`).
- `cmd.timeoutMs` is how long the controller waits for the `result`: 10 s unless the caller asks for more, at most 120 s through the REST API. A `system.exec` with a longer `timeoutMs` of its own keeps running after that, but its result comes too late.
- `input.touch` is one finger, as a fraction of the screen picture (`screen.capture`), so the controller needs to know nothing of the panel's size, rotation or zoom. A touch is a `down`, any `move`s, then an `up`, in order. `input.key` presses a named key, or types `text` into whatever has focus. Both act on the kiosk page only.
- `codec` is `jpeg` unless given. `h264` needs the capability `camera.h264`, which needs a hardware encoder; `quality` then means nothing. A device may be asked for both kinds from one camera at once.
- The agent stops a stream itself when no `stream.keepalive { streamId }` has come for 15 s, so a camera isn't left on.
- `streamId` (chosen by the controller) and `mediaId` (chosen by the agent) are 1–16 characters from `[0-9A-Za-z_-]`, as they travel in the 16-byte field of binary frames (§6).
- For `screen.capture` and `camera.snapshot` the agent sends the binary frame **before** the `result`, so the controller has the image when the result arrives.

## 6. Binary media frames

Every binary WebSocket frame:

```
byte 0      : frame kind  (1 = screen, 2 = camera)
bytes 1–16  : streamId or mediaId (ASCII, right-padded with 0x00)
bytes 17–24 : capture timestamp, uint64 BE, ms since epoch
bytes 25–   : payload: a JPEG, or one picture of H.264 in a stream started with that codec
```

- Agents drop frames (never queue them) while the socket buffers more than 1 MB: the latest frame wins.
- H.264 is a byte stream with start codes (Annex B), one picture per frame, without B-frames. The first picture is a keyframe, and there is another at least every 2 s; each comes with its SPS and PPS. The buffer limit is 256 KB instead of 1 MB, and after dropping a picture the agent drops everything up to the next keyframe.
- Defaults: maxWidth 1280 and quality 70, filled in by the agent. `fps` is required; the controller asks for 5 unless a viewer wants another rate. `maxWidth` is 16–7680.

## 7. OTA update flow

```mermaid
sequenceDiagram
    participant C as Controller
    participant A as Agent
    participant U as Installer (Linux updater / Android)
    C->>A: cmd agent.update { version, url, sha256, signature }
    A->>C: event agent.updating
    A->>C: GET artifact (device credentials)
    A->>A: check sha256
    A->>C: result { version }
    A->>U: install
    alt installed and connected
        A->>C: hello { agentVersion: new }
    else refused or rolled back
        A->>C: event agent.updateFailed
    end
```

1. The controller sends `agent.update` with an artifact URL on the controller, its `sha256` and an Ed25519 `signature` over the sha256 (its 32 bytes, not the hex).
2. The agent sends `event agent.updating`, downloads with its device credentials, checks the hash and answers with the `result`. The signature is checked where the update is installed.
3. Linux: a root-owned updater checks the signature against `/opt/panelkeeper/update-key.pem`, unpacks to `/opt/panelkeeper/releases/<version>`, installs the system files in it, atomically swaps the `current` symlink and restarts the agent. If the controller doesn't accept the new version's connection within 60 s, or a restarted kiosk doesn't stay up, it puts everything back and the old version sends `event agent.updateFailed` (`04-agent-linux.md` Decision 18).
   Android: installs through a `PackageInstaller` session (silent as device owner); the app restarts itself on `MY_PACKAGE_REPLACED`. Android checks the APK's certificate instead of the agent checking the signature, and refusals come back as `event agent.updateFailed` with Android's reason. There is no rollback (`05-agent-android.md` Decisions 14–15).
4. The new agent's `hello.agentVersion` confirms success, and the controller marks the deployment done.

## 8. Versioning

- `v` in every message is `PROTOCOL_VERSION`. Additive changes (new optional fields, commands, events, capabilities) don't bump it.
- The controller accepts the versions in `SUPPORTED_PROTOCOL_VERSIONS` (`packages/protocol/src/version.ts`); today that is only 1. When version 2 comes, the controller should accept 1 as well, so tablets can be updated one at a time.
- So receivers tolerate unknown fields, capabilities, event names and command names. Closed enumerations (`platform`, `result.error.code`, frame kind) change only with a version bump.
- Config fields added after agents shipped are optional in the schema, even though the controller always sends them, so that a new agent accepts the config of an older controller (Decision 15).

### Decisions

1. **Media ids are 16 characters, not ULIDs.** The id field of a binary frame is 16 bytes and a ULID is 26 characters, so `streamId`/`mediaId` are 1–16 characters of `[0-9A-Za-z_-]` (the protocol package makes 16 random Crockford base32 characters). `cmd.id` stays a ULID.
2. **`stream.keepalive` is a controller → agent message** with `{ streamId }`.
3. **`kiosk.maintenance` is in the catalogue** with capability `kiosk.maintenance`, as `05-agent-android.md` describes.
4. **Config fields the other docs need are in the schema:** `display.offMode`, `android.maintenancePin`, `linux.execAsRoot`, `linux.rotation`, `linux.chargeLimit`.
5. **`state.patch` shape:** `{ state: <partial> }`, deep-merged, with `null` meaning unknown rather than delete.
6. **Binary frame before `result`** for one-shot captures, so the controller can resolve the request as soon as the result arrives.
7. **Envelope:** `v`, `type`, `ts` are required everywhere; `id` on `cmd`/`result`. Doc examples leave out `v`/`ts` and the doc test adds them.
8. **HTTP errors** are `{ error: { code, message } }`, like `result.error`. The controller's REST API (03) uses the same shape.
9. **`config.applied.errors[]`** are `{ path, message }` objects (JSON Pointer path), so the admin UI can point at the bad field.
10. **Open vs. closed sets:** capabilities, event names and command names are open strings, so additive changes don't break older receivers; `platform` and `result.error.code` are closed enums.
11. **Schemas are written once in TypeBox** (`packages/protocol/src/schemas`). The TypeScript types come from them, and `pnpm gen:schemas` writes the JSON Schema files to `packages/protocol/schemas/` (committed, for the Android CI test). A test fails if the committed files are stale.
12. **`agent.update` answers once the update is downloaded**, before it is installed, and doesn't wait behind other commands. What happens next shows in the next `hello.agentVersion` (it worked) or `agent.updateFailed` (it didn't).
13. **H.264 uses the camera frame kind.** The controller knows from the `streamId` what it asked for, so no new frame kind is needed, which would mean a new `PROTOCOL_VERSION`. Agents that don't report `camera.h264` never see `codec`. `video` is optional in the config schema (§8).
14. **Person detection is additive:** capability `camera.detect`, event `person`, optional config section `detection`. Agents without the capability never see a reason to watch, and the controller watches for them when `where` allows it. The event says when someone comes and goes rather than every sighting, so Homey gets two events per visit, not two a second.
15. **Rotation is per platform: `linux.rotation` and `android.rotation`.** Both mean the picture turned that many degrees clockwise on the panel, from the panel's natural orientation. `android.rotation` came after `linux.rotation` had shipped, so it is a separate field rather than both moving to `display`, which would break installed agents. Android also has `"auto"`, its default, which leaves rotation to the tablet. The field is optional in the schema (missing = `"auto"`): a required field made a new Linux agent reject every config from an older controller (§8).
16. **Cameras turn on their own, by id:** `cameras.<id>.rotation`, not a rotation that follows the screen. A camera can sit in the tablet at a different angle from the screen, and front and rear cameras can differ, so each camera has its own value. The agent turns the picture where it is made, so the controller, Homey and person detection all get it upright without knowing. Optional, so an older agent ignores the section.
17. **Remote touch and keys act on the kiosk page:** capability `input`, commands `input.touch` and `input.key`. Each agent gives them to its own kiosk: the Linux agent through Chrome's DevTools connection (`Input.dispatchTouchEvent`, `Input.dispatchKeyEvent`, `Input.insertText`), the Android agent to the kiosk window. So neither needs a virtual input device or an accessibility service, and nothing outside the kiosk can be touched (Android Settings in maintenance mode, for one). Points are fractions of the screen picture, because that is what the admin sees and clicks. One finger only. Text is typed as text, not as key presses, so any character works. The controller audits where each touch starts and which key is pressed, but typed text only as its length, as it may be a password.
18. **Kiosk addresses are http, https or `about:blank`**, in `kiosk.url` and `kiosk.loadUrl`. A `javascript:` address would run in the page the tablet shows (a dashboard with its own login), and `file:` or `data:` would open what the kiosk isn't meant to show, so an API token could do more than choose the page. The schema refuses the rest, so the controller answers 400 and agents refuse them too.
19. **Timings in seconds stop at a day:** `kiosk.reloadOnErrorS`, `display.screenTimeoutS` and `telemetryIntervalS` are at most 86400, because Node runs a timer longer than 2³¹ ms after 1 ms. Tightening a range like this is safe because an agent answers a `config` it can't validate with `config.applied` `ok: false` and the paths, rather than dropping it.
20. **`screen.lightLux` is a rough reading, sent sparingly.** The agent reads the sensor every 30 s and reports a value at least 1 lux and 10 % away from the last one it reported, because a sensor is never still and each patch reaches the admin page and Homey. Sensors aren't calibrated against each other, and the number depends on where the tablet hangs, so compare a panel only with itself. The field is optional in the schema: agents from before it leave it out, which is how the admin page tells them from a tablet without a sensor (`null`).
21. **Brightness fades, and the agent works out the sun itself.** The config holds a place and two levels, not times: sunrise times would need a new config every day, and a panel that is cut off from the controller would fall behind. The brightness asked for at a moment is the first matching schedule window, else a level between `darkBrightness` (the sun 6° under the horizon or lower, the end of civil twilight) and `brightness` (6° above it or higher), in proportion to the sun's height, so the fade is as long as dusk is there and then, and a place where the sun doesn't set needs no special case. What is shown is that, averaged over the last 15 minutes, which makes a window's start and end fade too, and depends only on the time, so a restart doesn't disturb it. The capability `display.sun` says an agent does this: older ones change at the window's edges and ignore the sun, and the admin page shows them so. `packages/protocol/test/brightness-examples.json` holds the TypeScript, Kotlin and admin-page versions to the same results.
22. **The light in the room adjusts the sun's brightness, and doesn't replace it.** A sensor in a tablet on a wall reads its own corner, and two tablets read different numbers in the same room, so each is taught its own: `darkLux` with the lights off, `brightLux` with them on. Between the two, in proportion to the logarithm of the light (as eyes see it), it takes up to 20 points from Decision 21's brightness or adds up to 20, but never goes past `brightness` or `darkBrightness`, so the two levels people set stay the limits. A schedule window is left as it is: a night at 5 % means 5 %. The agent averages its last three readings and ignores a change of less than 3 points, so someone walking past or a cloud doesn't show, and it moves at most 4 points every 30 s. The light doesn't end a brightness set by hand, only the next fade does. Without a reading, or with `brightLux` not above `darkLux`, the sun decides alone. The capability `display.light` says that an agent does this and that the tablet has a sensor. `brightness-examples.json` covers this too.
