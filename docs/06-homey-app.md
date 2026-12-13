# 06 — Homey app

Homey Apps SDK v3, TypeScript. App id: `com.thomassidor.panelkeeper`. Target Homey Pro (2023). Talks **only** to the controller REST/SSE API (`docs/03-controller.md` §3).

Check the current Homey SDK documentation before implementing — in particular the camera/video APIs, which change between firmware versions.

## 1. Settings and connection

- App settings page: controller URL, API token, "Test connection" button (calls `GET /api/v1/devices`).
- The app holds one long-lived SSE connection to `/api/v1/events` with `Last-Event-ID` resume and backoff (1 s → 60 s).
- If the controller is unreachable, all devices are marked unavailable with message "Controller offline".

## 2. Driver `panel`

### Pairing
Pair view `list_devices` → `GET /api/v1/devices` → one Homey device per tablet. Device `data.id` = controller device id. Capabilities are added based on the device's reported capabilities.

### Capabilities
| Homey capability | Source / action |
|---|---|
| `onoff` | `state.screen.on` ↔ `display.setPower` |
| `dim` | `state.screen.brightness / 100` ↔ `display.setBrightness` |
| `measure_battery` | `state.battery.level` |
| `alarm_battery` | level < 15 and not charging |
| `panel_charging` (custom, boolean, read-only) | `state.battery.charging` |
| `panel_url` (custom, string, read-only, not shown on the device: Homey does not wrap long text, which breaks the layout) | `state.kiosk.url` |
| `measure_temperature` | `state.battery.temperatureC` (optional; hide if null) |
| `alarm_motion` | The `person` event: on when someone comes, off once nobody has been seen for 10 seconds. Only on panels with a camera, and only while person detection is on in the settings |

Availability: `setUnavailable("Tablet offline")` on `device.offline`, `setAvailable()` on `device.online`.

### Camera images
- `screen` image: `this.homey.images.createImage()` with `setStream` fetching `GET /devices/:id/screen.jpg`; registered via `setCameraImage('screen', 'Screen', image)`.
- `camera` image (if capability present): same with `camera.jpg`, registered as `setCameraImage('front', 'Camera', image)`.
- Live camera video: `this.homey.videos.createVideoRTSP()`, with the address from `POST /devices/:id/video` (Decision 2).

### Device settings
Kiosk URL, default brightness, night schedule (from/to/brightness), screen-off mode, where video is encoded — saved via `PATCH /devices/:id/config` in `onSettings`.

## 3. Flow cards

**Triggers**
- Panel was touched (`device.event` touch)
- Panel went offline / came online
- Kiosk page failed to load (token: error message)
- Battery dropped below X %
- A person was seen (tokens: camera, certainty in %)

**Conditions**
- Panel is online
- Panel screen is on
- Panel is showing URL containing …
- Person detection is / is not on

**Actions**
- Show URL … (with "keep as default" checkbox → `persist`)
- Reload page
- Set brightness to … % (with persist option)
- Turn screen on / off
- Watch for people with the front camera / the rear camera / no camera (off); the other person detection settings stay
- Wake screen for N seconds, then restore
- Take screenshot (returns image token)
- Take camera snapshot (returns image token)
- Reboot panel

## 4. Dashboards

Panelkeeper doesn't draw dashboards. A typical setup points the kiosk URL at a Homey dashboard, and any Homey dashboard can show the tablets' camera and state through their Homey devices. There is no code dependency on any dashboard app.

## 5. Tests

- Unit tests for SSE parsing, capability mapping and settings → config patch translation.
- Run against the simulator (`tools/simulator`) with `homey app run` for manual end-to-end checks.

### Decisions

1. **The app lives in `homey-app/`**, uses ES modules and needs Homey 12.9.0 or later, which runs Node.js 22. It has no runtime dependencies. It doesn't use `packages/protocol`: it only talks to the REST API, and the Homey CLI can't package workspace links. Its tests run it against the real controller with simulated tablets instead, with only Homey itself faked.
2. **Cameras show live video, the screen only pictures.** Homey plays no MJPEG, so the controller makes RTSP of it (`03-controller.md` Decision 23). The app asks for a new address each time someone watches. A camera with video gets no picture as well: Homey lists every picture and video in one menu, so it would be there twice (seen on a real Homey, December 2026). (Until December 2026: pictures only.)
3. **Short absences don't count.** A panel or controller that is gone for under 20 seconds (an update, a restart) doesn't become unavailable or start a Flow. An unreachable controller never starts *went offline*.
4. **Every (re)connect fetches all panels again**, so nothing stays wrong after a gap. `Last-Event-ID` is still sent, but a touch or page error that is over a minute old starts no Flow.
5. **No Flow cards for what Homey already has.** *Turn the screen on/off* and *the screen is on* come with the `onoff` capability.
6. **Capabilities are added when a panel starts to report them, and never removed**, because removing one breaks Flows.
7. **Dimming a panel in Homey is temporary**, as in the controller. The device setting, or *Keep as the panel's brightness* in the Flow card, changes it for good.
8. **The night in the device settings is the schedule's first window.** Others, made on the admin page, are kept.
9. **The device class is `other`.** As a `light`, the tablets would turn off with "all lights".
10. **`homey-app/app.json` is committed but generated** by the Homey CLI from `.homeycompose` and the driver's `*.compose.json` files.

11. **Person detection is three device settings** (December 2026): which camera watches ("Off", "Front camera", "Rear camera"), where the pictures are looked at, and whether the screen turns on for someone. Homey's dropdowns are the same for every device, so the camera is chosen by side: by its name, or else the first camera is the front one and the second the rear one. A panel without the chosen camera refuses the setting.

12. **The motion alarm is cleared when the panel or the controller restarts** (December 2026): when the panel's agent connects again (`device.online`, also after a restart too short to count as offline) or the controller asks for a `resync`. Person detection starts afresh then, and the "gone" of whoever was there may have been lost; someone still there is seen again in the first picture. A dropped connection that loses no events leaves the alarm as it is.

13. **The app's look follows `docs/design.md`** (December 2026). `brandColor` stays `#1F4E5F`. The app icon is the one-colour mark and the `panel` driver's icon a different drawing (the tablet with a dashboard on it), as Athom wants them to differ. The driver images are the tablet on white. Athom wants the app images to be a lifestyle photo; until there is one, `assets/images/` holds placeholders in the brand's colours, which the App Store review may refuse.
