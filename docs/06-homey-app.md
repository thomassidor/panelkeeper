# 06 — Homey app

Homey Apps SDK v3, TypeScript, in `homey-app/`. App id `com.thomassidor.panelkeeper`, for Homey Pro with firmware 12.9.0 or later (Decision 1). The app talks **only** to the controller's REST/SSE API (`03-controller.md` §3), never to the tablets. Installing and using it: [homey-app/README.md](../homey-app/README.md).

```mermaid
flowchart LR
    subgraph Homey
        App[Panelkeeper app]
        Player[Homey camera player]
    end
    C[Controller]
    App -- "REST /api/v1: panels, commands, config" --> C
    C -- "SSE /api/v1/events: state and events" --> App
    App -- "GET screen.jpg, camera.jpg" --> C
    App -- "POST /devices/:id/video" --> C
    Player -- "RTSP, at PK_RTSP_PORT (8554 in the compose file)" --> C
```

## 1. Settings and connection

- App settings page: controller address (`https://`, or `http://`; Decision 15), API token, and a **Test and save** button. It calls `GET /api/v1/devices` with them and saves them only if that works; then it says how many panels it found.
- The app holds one long-lived SSE connection to `/api/v1/events` with `Last-Event-ID` resume and backoff (1 s → 60 s; Decision 16). Every (re)connect fetches all panels again (Decision 4). Panel events that arrive more than 60 s after they happened start no Flows; their age is measured on the controller's clock, read from the stream's `Date` header, so a Homey whose clock is off doesn't drop them all.
- A panel that can't be used is unavailable, with one of these messages (`lib/panels.ts`):
  - "Set up Panelkeeper in the app’s settings": no address or token saved.
  - "Connecting…": while the app first connects.
  - "The controller refuses the API token: enter a new one in the app’s settings": it answers, but the token was revoked, or is another controller's. Shown at once, since waiting doesn't help.
  - "Can’t reach the Panelkeeper controller": the first connection failed, or a working one has been gone for 20 s (Decision 3).
  - "This panel was removed from Panelkeeper": the controller no longer lists it.
  - "The panel is offline": the controller says so. A panel that was online gets 20 s first (Decision 3).

## 2. Driver `panel`

### Pairing
Pair view `list_devices` → `GET /api/v1/devices` → one Homey device per tablet, with `data.id` the controller's device id. Capabilities follow what the device reports (Decision 6).

### Capabilities
| Homey capability | Source / action |
|---|---|
| `onoff` | `state.screen.on` ↔ `display.setPower` |
| `dim` | `state.screen.brightness / 100` ↔ `display.setBrightness` (Decisions 7 and 20) |
| `measure_battery` | `state.battery.level`. No `alarm_battery` next to it (Decision 19) |
| `panel_charging` (custom, boolean, read-only) | `state.battery.charging` |
| `panel_url` (custom, string, read-only, not shown on the device: Homey does not wrap long text, which breaks the layout) | `state.kiosk.url` |
| `measure_temperature` | `state.battery.temperatureC`, titled "Battery temperature". Added once the panel reports one |
| `measure_luminance`, titled "Light in the room" | `state.screen.lightLux`, in lux. Added once the panel reports a reading; a rough number, to compare a panel only with itself (`02-protocol.md` Decision 20) |
| `alarm_generic`, titled "Needs attention" | On while the page fails to load (`state.kiosk.loaded` false with a `lastError`), and after an `agent.updateFailed` event until an `agent.updating` event or another `agentVersion` (Decision 17). Added to every panel with `kiosk` |
| `button.reload`, titled "Reload the page" | → `kiosk.reload`. Added to every panel with `kiosk`. Not the quick action, so a tap on the device's tile still turns the screen on or off |
| `button.own_page`, titled "Show its own page" | → `kiosk.loadUrl` with `config.kiosk.url`; ends *Show a page for N minutes*. Added with `button.reload` |
| `button.clear_cache`, `button.maintenance`, `button.reboot` | → `kiosk.clearCache` and a hard reload; `kiosk.maintenance` for 10 minutes (only panels that report it: Android); `device.reboot`. Maintenance actions, so they are in the device's settings and not a stray tap away |
| `alarm_motion` | The `person` event: on when someone comes, off once nobody has been seen for 10 seconds (Decision 12). Added to every panel with a camera; it only changes while person detection is on |

`setUnavailable(<message>)` with the messages in §1; `setAvailable()` once the panel is online and the controller reachable.

Renaming a device in Homey renames the panel in Panelkeeper too (`onRenamed` → `PATCH /devices/:id`, trimmed to the controller's 64 characters). Not the other way round: a name given in Homey stays.

### Camera images
- `screen`, only if the panel reports `screen.capture`: an image from `this.homey.images.createImage()` whose stream is `GET /devices/:id/screen.jpg`, registered with `setCameraImage('screen', 'Screen', image)`.
- One entry per camera, with id `camera-<cameraId>`, titled "Camera" if the panel has one camera and with the camera's label otherwise. If the controller reports `video` for the panel (it has `PK_RTSP_PORT` set), each camera gets live video only: `this.homey.videos.createVideoRTSP()`, registered with `setCameraVideo`, with the address from `POST /devices/:id/video` (Decision 2). Otherwise it gets a picture from `camera.jpg?cameraId=<cameraId>`.
- Homey can't take a picture or video away again, so a camera keeps what it got first until the app restarts, even if the controller turns live video on or off meanwhile.

### Device settings
Page to show (`kiosk_url`), brightness, what the screen does when off (`off_mode`), where video is encoded (`video_encoder`), person detection (`detection_camera`, `detection_where`, `detection_wake`; Decision 11), and the night: **Dim at night** (`night_enabled`), from, to and brightness (Decision 8). `onSettings` saves them with `PATCH /devices/:id/config`; `drivers/panel/driver.settings.compose.json` defines them.

## 3. Flow cards

**Triggers**
- The panel was touched (`device.event` touch)
- The panel went offline / came online
- The page loaded (`kiosk.loaded`; tokens: `url`, and `title`, the page title)
- The page failed to load (tokens: `error`, the message, and `url`, the page)
- The battery dropped below a level (argument: the percentage; token: `level`)
- A person was seen (tokens: `camera`, and `score`, "Confidence (%)")
- No one is seen any more (the `person` event with `present: false`; token: `camera`)
- An update failed (`agent.updateFailed`; tokens: `version`, the one refused, and `error`)

**Conditions**
- The panel is online
- The panel is charging (`state.battery.charging`)
- The battery is below a level (argument: the percentage; an unknown level is not below any)
- The page contains … (`state.kiosk.url`)
- Person detection is on

**Actions**
- Show a page (with "keep as default" → `persist`)
- Show a page for N minutes, then the panel's own page (`config.kiosk.url`) again. Another page shown meanwhile, from either card, cancels the going back. When to go back is kept in the device's store, so it happens after an app restart too (at once, if the time has passed). If that fails, it is tried again every minute.
- Reload the page
- Clear the cache and reload the page (`kiosk.clearCache`, then `kiosk.reload { hard: true }`)
- Set the brightness (with persist option)
- Turn person detection on or off: watch with the front camera, the rear camera, or none; the other detection settings stay
- Wake the screen for N seconds, then turn it off again if it was off. A touch starts the N seconds over. It stays on if its state wasn't known, or if someone turned it off and on again meanwhile (in Homey, on the admin page or by the schedule).
- Take a screenshot (image token)
- Take a photo with the camera (image token). Each screenshot or photo is an image of its own, so a later one doesn't change it; a device keeps its newest 10 and unregisters older ones.
- Let people leave the kiosk for N minutes (`kiosk.maintenance`; Android only, others refuse it)
- Restart the panel

*Turn the screen on/off* and *the screen is on* are Homey's own cards for `onoff` (Decision 5).

## 4. Dashboards

Panelkeeper doesn't draw dashboards. A typical setup points the kiosk URL at a Homey dashboard, and any Homey dashboard can show the tablets' cameras and state through their Homey devices.

### The Panels widget
A Homey dashboard widget (`widgets/panels/`) shows the panels chosen in Homey's device picker (`devices`, type `app`, several, in the order chosen). Each panel has a row: the status dot (filled and online, or a hollow ring with the message from §1, or *Offline since 19:02* from `lastSeenAt`), the name it has in Homey, *Screen on · 70%* or *Screen off*, and the battery (amber under 25 %, red under 15 % unless charging, a bolt while charging).

- A tap on a row opens the panel's controls: the screen switch and the brightness (`PUT /:id` with `on` or `brightness`). The change shows at once and the real state follows; the list isn't redrawn while a finger is on the slider.
- Setting **Picture** (`picture`: `none`, `screen` or `camera`, the first camera; `none` by default; an old `show_screen: true` counts as `screen`): the panels sit two abreast with a 640 px wide picture in a dark frame, taken when the widget opens, every minute while it is visible, and when someone taps it. An offline panel's last picture is greyed; without one, and while the screen is off, the pane is unlit (no picture is taken of a screen that is off). The picture is placed out of the frame's flow and each grid column is `minmax(0, 1fr)`, because in the iOS app (Safari's engine) the picture's own width would otherwise widen its column over the next panel.
- The widget's API: `GET /?ids=<Homey device ids>` gives each panel's status (`PanelSummary` in `drivers/panel/device.ts`); `GET /screen/:id` and `GET /camera/:id` a picture as a `data:` URL; `PUT /:id` turns the screen on or off or sets the brightness.
- The app sends the realtime event `panels` (at most every 500 ms) when anything about a panel changes; the widget then reads the status again, and also every minute in case an event was missed (Decision 14).

## 5. Tests

`pnpm test` at the repo root runs them. `test/app.test.ts` runs the app against the real controller with simulated tablets, with only Homey faked (`test/fake-homey.ts`); `lib.test.ts` covers the SSE parser, the capability mapping and settings → config patches, `panels.test.ts` the event stream and the client; `i18n.test.ts` the translations (Decision 18). `homey app run` runs it on a real Homey, against the simulator (`tools/simulator`) or real panels.

### Decisions

1. **The app lives in `homey-app/`**, uses ES modules and needs Homey 12.9.0 or later, which runs Node.js 22. It has no runtime dependencies. It doesn't use `packages/protocol`: it only talks to the REST API, and the Homey CLI can't package workspace links. Its tests run it against the real controller with simulated tablets instead, with only Homey itself faked.
2. **Cameras show live video, the screen only pictures.** Homey plays no MJPEG, so the controller makes RTSP of it (`03-controller.md` Decision 23). The app asks for a new address each time someone watches. A camera with video gets no picture as well: Homey lists every picture and video in one menu, so it would be there twice.
3. **Short absences don't count.** A panel or controller that is gone for under 20 seconds (an update, a restart) doesn't become unavailable or start a Flow. An unreachable controller never starts *went offline*: absences are not counted while it is away, and a panel that is offline when it comes back gets 80 seconds, because agents wait up to 72 s before they try again (`02-protocol.md`).
4. **Every (re)connect fetches all panels again**, so nothing stays wrong after a gap. `Last-Event-ID` is still sent, but a touch or page error that is over a minute old starts no Flow. It still changes what Homey shows, such as the motion alarm and *Needs attention*, so those are right after a gap. A state report from before the reconnect is skipped: the panels just fetched have it already, and an old one would show, and start Flows for, what is long over.
5. **No Flow cards for what Homey already has.** *Turn the screen on/off* and *the screen is on* come with the `onoff` capability.
6. **Capabilities are added when a panel starts to report them, and not removed when it stops**, because removing one breaks Flows. The one exception is the battery alarm (Decision 19).
7. **Dimming a panel in Homey is temporary**, as in the controller. The device setting, or *Keep as the panel's brightness* in the Flow card, changes it for good.
8. **The night in the device settings is the panel's brightness schedule: its times are the first window's, and *Dim at night* turns all of it off and on.** With only the first window turned off, the next one would be the first and the setting would turn itself on again, and the panel would still dim. The windows turned off are kept in the device's store, since the controller has no place for a schedule that is off, and come back as they were, with any change made to the times in Homey meanwhile. The setting is on whenever the panel has a schedule: one made on the admin page while it is off turns it on, and takes the place of the one that was kept. Removing the device from Homey while it is off loses what was kept.
9. **The device class is `other`.** As a `light`, the tablets would turn off with "all lights".
10. **`homey-app/app.json` is committed but generated** by the Homey CLI from `.homeycompose` and the `*.compose.json` files of the driver and the widget.
11. **Person detection is three device settings**: which camera watches ("Off", "Front camera", "Rear camera"), where the pictures are looked at, and whether the screen turns on for someone. Homey's dropdowns are the same for every device, so the camera is chosen by side: by its name, or else the first camera is the front one and the second the rear one. A panel without the chosen camera refuses the setting.
12. **The motion alarm is cleared when the panel or the controller restarts**: when the panel's agent connects again (`device.online`, also after a restart too short to count as offline) or the controller asks for a `resync`. Person detection starts afresh then, and the "gone" of whoever was there may have been lost; someone still there is seen again in the first picture. It is cleared when the app starts too, since Homey keeps the alarm but not the events; someone still in view then is seen again only after they left. A dropped connection that loses no events leaves the alarm as it is.
13. **The app's look follows `docs/design.md`.** `brandColor` is `#1F4E5F`. The app icon is the one-colour mark; the `panel` driver's icon is a line drawing of the tablet seen from its right (`artwork/driver-icon.py`), as Athom wants the two to differ. The driver images are the tablet on white; the app images are drawn tablets with a dashboard on the brand teal, which Athom's rules allow in place of a lifestyle photo (`design.md` Decision 8).
14. **The Panels widget is told that something changed, not what.** The realtime event carries nothing, and the widget asks for the status of its own panels, so one event serves every widget whatever panels it shows, and a missed event costs at most a minute. Screen pictures are taken only while a widget with them is visible, once a minute, because each one is work for the tablet.
15. **The settings page never gets the saved API token back.** It asks the app's `GET /connection` for the address and whether a token is saved; the token field then says "Saved. Leave empty to keep it.", and an empty field keeps the saved token, but only for the address it was saved with, so it never goes to a new address. Saving the same address and token again keeps the connection as it is. An `http://` address is allowed (a controller on the home network often has no certificate), with a hint that the token then travels unencrypted.
16. **The backoff starts over only after a stream that worked**: one that brought an event or lasted 30 seconds. A proxy that accepts `/events` and closes it at once would otherwise make the app reconnect, and fetch all panels, every second. A stream is closed whenever the app gives it up, also when fetching the panels after connecting fails.
17. **"Needs attention" is one alarm for what someone has to look at**: the page failing to load, and an update that failed. `alarm_generic` so dashboards and Flows can show it without a trigger. A failed update is kept in the device's store with the version the panel had then, so it lasts through app restarts; it ends when an update is tried again (`agent.updating`) or the panel reports another version, the sign that one worked.
18. **The app speaks English, Dutch, German and Danish**: Homey's largest markets and the maintainer's language. Every text people see is in `locales/<lang>.json` or in the compose files' translation objects, also the code's error messages, which get Homey's `__` (`lib/i18n.ts`). What the controller sends, such as a command's error or a camera's name, is shown as it is. Informal address, as Homey itself uses. The admin page is English only, so its menu names stay English in every language. `test/i18n.test.ts` fails if a text lacks a language or a language changes a `__tag__`, `[[arg]]` or `!{{…}}`.
19. **A panel has the battery level, and no battery alarm.** Homey's rules allow only one of `measure_battery` and `alarm_battery`, and ask for the level where a device reports one; both would show the battery twice. The app removes `alarm_battery` from panels that were paired with it when it starts, without the controller, so nobody has to pair again. Flows with Homey's cards for that alarm break; the app's own *The battery dropped below …%* and *The battery is below …%* take their place, with a level people choose themselves.
20. **Every brightness goes through one check** (`brightnessPercent` in `lib/mapping.ts`): dimming in Homey, the Flow card, where a tag can bring any number, and the widget. A number outside 0 to 100 becomes 0 or 100 and is rounded, since what was meant is clear; anything that isn't a number is refused. The controller refuses what is not a whole number from 0 to 100 as well, for every client.
