# 06 — Homey app

Homey Apps SDK v3, TypeScript. App id: `com.thomassidor.panelkeeper`. Target Homey Pro (2023). Talks **only** to the controller REST/SSE API (`docs/03-controller.md` §3).

Check the current Homey SDK documentation before implementing — in particular the camera/video APIs, which change between firmware versions.

## 1. Settings and connection

- App settings page: controller address (`https://`, or `http://`), API token, and a **Test and save** button. It calls `GET /api/v1/devices` with them and saves them only if that works; then it says how many panels it found.
- The app holds one long-lived SSE connection to `/api/v1/events` with `Last-Event-ID` resume and backoff (1 s → 60 s). Panel events that arrive more than 60 s after they happened (replayed after a reconnect) start no Flows; their age is measured on the controller's clock, read from the stream's `Date` header, so a Homey whose clock is off doesn't drop them all.
- A panel that can't be used is unavailable, with one of these messages (`lib/panels.ts`):
  - "Set up Panelkeeper in the app’s settings": no address or token saved yet.
  - "Connecting…": while the app first connects.
  - "Can’t reach the Panelkeeper controller": the first connection failed, or a working one has been gone for 20 s (Decision 3).
  - "This panel was removed from Panelkeeper": the controller no longer lists it.
  - "The panel is offline": the controller says so. A panel that was online gets 20 s first (Decision 3).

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
| `alarm_generic`, titled "Needs attention" | On while the page fails to load (`state.kiosk.loaded` false with a `lastError`), and after an `agent.updateFailed` event until an `agent.updating` event or another `agentVersion` (Decision 17). Added to every panel with `kiosk` |
| `alarm_motion` | The `person` event: on when someone comes, off once nobody has been seen for 10 seconds. Added to every panel with a camera; it only changes while person detection is on in the settings |

Availability: `setUnavailable(<message>)` with the messages in §1, `setAvailable()` once the panel is online and the controller reachable.

Renaming a device in Homey renames the panel in Panelkeeper too (`onRenamed` → `PATCH /devices/:id`, trimmed to the controller's 64 characters). Not the other way round: a name given in Homey stays.

### Camera images
- `screen` image, only if the panel reports `screen.capture`: `this.homey.images.createImage()` with `setStream` fetching `GET /devices/:id/screen.jpg`; registered via `setCameraImage('screen', 'Screen', image)`. Two Flow screenshots at once share the one image made for them.
- One entry per camera, with id `camera-<cameraId>`, titled "Camera" if the panel has one camera and with the camera's label otherwise.
- If the controller reports `video` for the panel (it has `PK_RTSP_PORT` set), each camera gets live video only: `this.homey.videos.createVideoRTSP()`, registered with `setCameraVideo`, with the address from `POST /devices/:id/video` (Decision 2). Otherwise each camera gets a picture: `setCameraImage` with `camera.jpg?cameraId=<cameraId>`. Homey can't take a picture or video away again, so a camera keeps what it got first until the app restarts, even if the controller turns live video on or off meanwhile.

### Device settings
Page to show (`kiosk_url`), brightness, what the screen does when off (`off_mode`), where video is encoded (`video_encoder`), person detection (`detection_camera`, `detection_where`, `detection_wake`; Decision 11), and the night: **Dim at night** (`night_enabled`), from, to and brightness (Decision 8). Saved via `PATCH /devices/:id/config` in `onSettings`; `homey-app/drivers/panel/driver.settings.compose.json` defines them.

## 3. Flow cards

**Triggers**
- Panel was touched (`device.event` touch)
- Panel went offline / came online
- The page loaded (`kiosk.loaded`; tokens: `url`, and `title`, the page title)
- Kiosk page failed to load (tokens: `error`, the message, and `url`, the page)
- Battery dropped below X %
- A person was seen (tokens: `camera`, and `score`, "Confidence (%)")
- No one is seen any more (the `person` event with `present: false`; token: `camera`)
- An update failed (`agent.updateFailed`; tokens: `version`, the one refused, and `error`)

**Conditions**
- Panel is online
- Panel is charging (`state.battery.charging`)
- Panel is showing URL containing …
- Person detection is / is not on

**Actions**
- Show URL … (with "keep as default" checkbox → `persist`)
- Show URL … for N minutes, then the panel's own page (`config.kiosk.url`) again; another page shown meanwhile, from either card, cancels the going back. The timer lives in the app, so a restart of the app forgets it.
- Reload page
- Clear the cache and reload the page (`kiosk.clearCache`, then `kiosk.reload { hard: true }`)
- Set brightness to … % (with persist option)
- Watch for people with the front camera / the rear camera / no camera (off); the other person detection settings stay
- Wake screen for N seconds, then restore
- Take screenshot (returns image token)
- Take camera snapshot (returns image token)
- Let people leave the kiosk for N minutes (`kiosk.maintenance`; Android only, others refuse it)
- Reboot panel

*Turn the screen on/off* and *the screen is on* are Homey's own cards for the `onoff` capability, not the app's (Decision 5).

## 4. Dashboards

Panelkeeper doesn't draw dashboards. A typical setup points the kiosk URL at a Homey dashboard, and any Homey dashboard can show the tablets' camera and state through their Homey devices. There is no code dependency on any dashboard app.

### The Panels widget
A Homey dashboard widget (`widgets/panels/`, Homey 12.3 or later) shows the panels chosen in Homey's device picker (`devices`, type `app`, several, in the order chosen). Each panel has a row: the status dot (filled and online, or a hollow ring with the message from §1, or *Offline since 19:02* from `lastSeenAt`), the name it has in Homey, *Screen on · 70%* or *Screen off*, and the battery (amber under 25 %, red under 15 % unless charging, a bolt while charging).

- A tap on a row opens the panel's controls: the screen switch and the brightness, for now, as the device's own switch and dimming do (`PUT /:id` with `on` or `brightness`). The change shows at once and the real state follows; the list isn't drawn again while a finger is on the slider.
- Setting **Picture** (`picture`: `none`, `screen` or `camera`, the first camera; `none` by default; the checkbox `show_screen` it replaced counts as `screen`): the panels sit two abreast with a picture in a dark frame, 640 px wide, taken when the widget opens, every minute while it is visible, and when someone taps it. An offline panel's last picture is greyed; without one, and while the screen is off, the pane is unlit (a screen that is off is black, so no picture is taken; one is taken as soon as it comes on). The picture is placed out of the frame's flow, and each panel's grid column is `minmax(0, 1fr)`: in the iOS app (Safari's engine) the picture's own width otherwise widened its column over the next panel.
- The widget's API: `GET /?ids=<Homey device ids>` gives each panel's status (`PanelSummary` in `drivers/panel/device.ts`); `GET /screen/:id` and `GET /camera/:id` a picture as a `data:` URL; `PUT /:id` turns the screen on or off or sets the brightness.
- The app sends the realtime event `panels` (at most every 500 ms) when anything about a panel changes; the widget then reads the status again, and also every minute in case an event was missed (Decision 14).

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

13. **The app's look follows `docs/design.md`** (December 2026). `brandColor` stays `#1F4E5F`. The app icon is the one-colour mark and the `panel` driver's icon a different drawing (the tablet with a dashboard on it), as Athom wants them to differ. (Since then: the driver icon is the tablet seen from its right, a line drawing, as Athom prefers driver icons; `artwork/driver-icon.py` draws it.) The driver images are the tablet on white. Athom wants the app images to be a lifestyle photo; until there is one, `assets/images/` holds placeholders in the brand's colours, which the App Store review may refuse. (Since then: the app images are drawn tablets with a dashboard on the brand teal, which Athom's rules allow; `design.md` Decision 8.)

14. **The Panels widget is told that something changed, not what** (December 2026). The realtime event carries nothing, and the widget asks for the status of its own panels, so one event serves every widget whatever panels it shows, and a missed event costs at most a minute. Screen pictures are taken only while a widget with them is visible, once a minute, because each one is work for the tablet.
15. **The settings page never gets the saved API token back** (December 2026). It asks the app's `GET /connection` for the address and whether a token is saved; the token field then says "Saved. Leave empty to keep it.", and an empty field keeps the saved token, but only for the address it was saved with, so it never goes to a new address. An `http://` address is allowed (a controller on the home network often has no certificate), with a hint that the token then travels unencrypted.

16. **The backoff starts over only after a stream that worked** (December 2026): one that brought an event or lasted 30 seconds. A proxy that accepts `/events` and closes it at once would otherwise make the app reconnect, and fetch all panels, every second. A stream is closed whenever the app gives it up, also when fetching the panels after connecting fails.

17. **"Needs attention" is one alarm for what someone has to look at** (December 2026): the page failing to load, and an update that failed. `alarm_generic` so dashboards and Flows can show it without a trigger. A failed update is kept in the device's store with the version the panel had then, so it lasts through app restarts; it ends when an update is tried again (`agent.updating`) or the panel reports another version, the sign that one worked.

18. **The app speaks English, Dutch, German and Danish** (December 2026): Homey's largest markets and the maintainer's language. Every text people see is in `locales/<lang>.json` or in the compose files' translation objects, also the code's error messages, which get Homey's `__` (`lib/i18n.ts`). Informal address, as Homey itself uses. The admin page is English only, so its menu names stay English in every language. `test/i18n.test.ts` fails if a text lacks a language or a language changes a `__tag__`, `[[arg]]` or `!{{…}}`.
