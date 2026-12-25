# 05 — Android agent

One APK, package `com.thomassidor.panelkeeper`, that is both device owner and kiosk. The package name can't change once a tablet is provisioned. Tested on a Samsung Galaxy Tab A7 10.4 (SM-T500, Android 12) on stock One UI with the bootloader locked; [hardware.md](hardware.md) lists tested hardware and known limits.

- Kotlin, `minSdk 30` (Android 11), `targetSdk 36` (Decision 4). Plain Views.
- Dependencies: OkHttp (WebSocket and downloads), kotlinx.serialization, CameraX, and `androidx.lifecycle:lifecycle-runtime` (the version CameraX brings is too old for the Kotlin compiler). No Google Play Services.
- Two Gradle modules: `core`, the protocol in plain Kotlin, and `app`, everything that touches the tablet (Decision 1).

## 1. Provisioning

### QR code

The controller's **Add a panel** page makes an Android Enterprise provisioning QR code (`controller/src/provisioning.ts`). On a factory-reset tablet with no account, six taps on the first setup screen open the QR scanner.

```mermaid
sequenceDiagram
    participant T as Tablet setup wizard
    participant C as Controller
    participant A as Panelkeeper app
    T->>T: scan the QR code, join the Wi-Fi in it
    T->>C: GET /agent/android/provision.apk?setup=… (HTTPS)
    T->>T: check the APK's certificate against the checksum, install it
    T->>A: GET_PROVISIONING_MODE, ADMIN_POLICY_COMPLIANCE (admin extras)
    Note over A: device owner now; saves controller URL, setup code, name
    A->>A: apply the policies that need no config (§2), start the kiosk
    A->>C: enroll with the setup code
    C-->>A: device id and secret
    C->>A: config
    A->>A: apply the rest of §2, show the page
```

The payload:

```json
{
  "android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME": "com.thomassidor.panelkeeper/.admin.AdminReceiver",
  "android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION": "https://<controller>/agent/android/provision.apk?setup=<setup code id>",
  "android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM": "<base64url sha256 of signing cert>",
  "android.app.extra.PROVISIONING_WIFI_SSID": "Example-Panels",
  "android.app.extra.PROVISIONING_WIFI_PASSWORD": "…",
  "android.app.extra.PROVISIONING_WIFI_SECURITY_TYPE": "WPA",
  "android.app.extra.PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED": false,
  "android.app.extra.PROVISIONING_SKIP_EDUCATION_SCREENS": true,
  "android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE": {
    "controllerUrl": "https://<controller>", "enrollmentToken": "pk_enr_…", "name": "kitchen" }
}
```

- `LEAVE_ALL_SYSTEM_APPS_ENABLED: false` makes Android disable the non-essential system apps: the main "strip it down" step.
- The Wi-Fi fields are left out when no Wi-Fi is given (a wired tablet). Security is `WPA`, `WEP` or `NONE`. The password goes only into the QR code; the controller never stores it.
- The checksum comes from the last uploaded APK (Decision 11).
- The tablet downloads the APK before it can reach anything but the QR code's Wi-Fi, so the controller must serve it over HTTPS with a publicly trusted certificate, or provisioning fails (`01-architecture.md` Decisions 1–3), and only after 10 to 15 minutes. On Android 17 it also fails when the controller is on the tablet's own network (Decision 30). **Add a panel** shows whether the tablet has asked for the app (`03-controller.md` Decision 44). The page warns when the controller's address isn't HTTPS. While no APK is uploaded, it shows the tablet tool's command instead of the form (`03-controller.md` Decision 41).
- `admin/ProvisioningActivity.kt` answers both steps Android 10 and later ask for; `AdminReceiver.onProfileProvisioningComplete` also saves the extras.

### ADB

For a tablet that Android won't set up with the QR code, the same app can be installed over USB: `adb install` of `provision.apk`, then the last two commands below. **Add a panel** shows them filled in. Unlike QR setup, this leaves the maker's apps on.

For development, with the debug app:

```
adb install -r -t app-debug.apk
adb shell dpm set-device-owner com.thomassidor.panelkeeper/.admin.AdminReceiver
adb shell am start -n com.thomassidor.panelkeeper/.SetupActivity \
  --es controllerUrl https://… --es enrollmentToken pk_enr_… --es name kitchen
```

`agent-android/scripts/dev-provision.sh` runs these steps. Debug builds are `testOnly` (Decision 5), hence `-t`. It only works when the tablet has no accounts.

The step-by-step guide for each way is [agent-android/README.md](../agent-android/README.md).

## 2. Device-owner policies applied on start (idempotent)

| Policy | API |
|---|---|
| Kiosk lock task, no system UI features but the status bar's time and icons if it is shown | `setLockTaskPackages`, `setLockTaskFeatures(LOCK_TASK_FEATURE_NONE` or `LOCK_TASK_FEATURE_SYSTEM_INFO)`, `startLockTask()` |
| Boot straight into kiosk | `addPersistentPreferredActivity` for `ACTION_MAIN`/`CATEGORY_HOME` |
| No lock screen | `setKeyguardDisabled(true)` |
| Status bar hidden, or shown with config `android.statusBar`; never to be pulled down | The kiosk activity's `WindowInsetsController` and the lock task feature above, and `setStatusBarDisabled(true)` for when the kiosk isn't locked (Decision 28) |
| Screen rotation | Kiosk activity's `requestedOrientation` from config `android.rotation`; `auto` leaves it to the tablet's auto-rotate (Decision 17) |
| Stay awake on charger | `setGlobalSetting(STAY_ON_WHILE_PLUGGED_IN, AC|USB|WIRELESS)` |
| Auto-grant permissions | `setPermissionGrantState` for CAMERA, POST_NOTIFICATIONS |
| Hide extra apps | `setApplicationHidden` for `config.android.hiddenPackages` (reversible; Decision 23), never Panelkeeper itself, Settings, the system UI or the WebView |
| OS update window | `setSystemUpdatePolicy(createWindowedInstallPolicy(…))` from `updates.osWindow` |
| Block tampering | `addUserRestriction` DISALLOW_ADD_USER and DISALLOW_MOUNT_PHYSICAL_MEDIA always; DISALLOW_FACTORY_RESET, DISALLOW_SAFE_BOOT and DISALLOW_DEBUGGING_FEATURES in release builds only (Decision 5) |
| Time zone | `setTimeZone` from config `timezone`, with `setAutoTimeZoneEnabled(false)` first: Android ignores the one it is given while it finds the time zone itself |
| Brightness | `setSystemSetting(SCREEN_BRIGHTNESS_MODE, manual)` + `setSystemSetting(SCREEN_BRIGHTNESS, …)` |
| Screen timeout | `setSystemSetting(SCREEN_OFF_TIMEOUT, Int.MAX_VALUE)`: Android never turns the screen off by itself. The agent counts `display.screenTimeoutS` from the last touch and turns the screen off |

**Maintenance mode** leaves lock task for a while, so someone can use Android's Settings. Two ways in:

- From the controller: command `kiosk.maintenance { minutes }` (1–60). A panel's **More** menu in the admin UI sends it as "Maintenance mode for 10 min".
- On the tablet: 7 taps in the top-left corner (64 dp square) within 3 s, then the PIN from config `android.maintenancePin` (Decision 6) → 5 min. Without a PIN in the config, the taps do nothing.

Maintenance turns the screen on, and opens the status bar and Android's Settings (Decision 22).

## 3. App structure

```
app/src/main/kotlin/com/thomassidor/panelkeeper/
PanelkeeperApp.kt             Application; sets up Panel when the process starts, and reopens a kiosk that is gone
SetupActivity.kt              setup over adb (dev-provision.sh): takes the controller URL and token
admin/AdminReceiver.kt        DeviceAdminReceiver: onProfileProvisioningComplete
admin/ProvisioningActivity.kt answers GET_PROVISIONING_MODE and ADMIN_POLICY_COMPLIANCE (QR setup)
admin/Policies.kt             applies section 2 from config
kiosk/Kiosk.kt                what the kiosk should show; maintenance mode
kiosk/KioskActivity.kt        full-screen WebView, immersive, lock task, corner taps, touch → event
kiosk/WebViewController.kt    load/reload/clear cache, error page + retry, a page's full screen
kiosk/StatusView.kt           the app's own full-screen views: connecting, a problem, a page that didn't load
kiosk/PinPad.kt               the maintenance PIN pad
agent/AgentService.kt         foreground service (type: systemExempted|camera), keeps the process alive
agent/Panel.kt                the app's single instances; starts the agent
agent/AndroidDriver.kt        what core's Agent calls to touch the tablet
agent/Store.kt                encrypted device credentials, last config, PIN lockout
agent/Telemetry.kt            BatteryManager, WifiManager, uptime, memory, storage, temps
agent/LightSensor.kt          the ambient light sensor (needs no permission)
media/ScreenCapture.kt        PixelCopy of KioskActivity window → JPEG (no MediaProjection)
media/CameraStreamer.kt       CameraX ImageAnalysis → JPEG or H.264 frames, auto-stop on keepalive loss
media/VideoEncoder.kt         camera pictures → H.264, with MediaCodec
display/DisplayControl.kt     brightness, screen off (DevicePolicyManager.lockNow), wake (wake lock, then the kiosk activity, which has `android:turnScreenOn` in the manifest)
update/Updater.kt             PackageInstaller session (core's Agent downloads and checks the sha256);
                              UpdateReceiver hears how the install went
BootReceiver.kt               BOOT_COMPLETED, MY_PACKAGE_REPLACED → open the kiosk, which starts the service
```

`core/` (`com.thomassidor.panelkeeper.core`) holds the agent itself: `Agent.kt` (enrolment, WebSocket, commands), `Config.kt`, `Protocol.kt`, `Commands.kt`, `BrightnessFollower.kt`, `Driver.kt` (the interface `AndroidDriver` implements), `H264.kt`, `Words.kt` (plain-words page errors), `PinLockout.kt`, `RunPosted.kt`.

- **Screen capture**: `PixelCopy.request(window, bitmap, …)` on the kiosk activity captures the WebView, hardware-accelerated content included, with no consent dialog. When the kiosk isn't in front (maintenance mode), the command fails (code `failed`, message `kiosk_not_foreground`).
- **Screen off**: config `display.offMode`. `black` (the default) shows a black overlay at the lowest brightness, so a touch wakes the panel; the touch that wakes it is swallowed. `off` turns the display off with `lockNow()`, which a touch can't wake on most tablets.
- **Updates**: a `PackageInstaller` session with the downloaded APK, without a prompt as device owner. After `MY_PACKAGE_REPLACED` the app starts the kiosk and service again. If Android refuses the APK (another certificate, an older version), the agent sends `agent.updateFailed` with Android's reason and keeps running (Decisions 14–15).

## 4. Build and signing

- The tablet tool (`03-controller.md` Decision 41) has each release's app unsigned, and signs it with a key it makes in `panelkeeper-keys`. From a checkout:
- `pnpm android-key` makes the release signing key once: `agent-android/secrets/release.jks` and `agent-android/keystore.properties`, both gitignored (`keystore.properties.example` is committed). Back them up: Android only updates an app with one signed by the same key.
- `pnpm release:android` builds the release APK, signed with that key, and wraps it in a signed `panelkeeper-android-<version>.pkupdate` (Ed25519, with `secrets/signing.key` from `pnpm signing-key`; `03-controller.md` Decision 19) for upload to the controller. It refuses uncommitted changes.

## 5. Tests

- JUnit tests in `core` need no Android: `AgentTest` runs the real agent against a made-up controller and checks everything it sends against the shared JSON Schemas; `ProtocolTest` covers backoff, frame headers, state diffs, the config, the brightness plan and rotation; `H264Test` keyframe handling; `WordsTest` the plain-words page errors; `PinLockoutTest` the PIN lockout; `RunPostedTest` how the app waits for its main thread. CI runs `./gradlew :core:test`, ktlint and a debug build: on every push to main, and on pull requests that change `agent-android/` or something else it is built from (the list is in `.github/workflows/ci.yml`, job `changes`).
- `agent-android/scripts/emulator-test.ts` drives a debug build on an emulator through a throwaway controller (`pnpm demo`, enrolled by `dev-provision.sh`): config, commands, screenshots, a page's full screen, cameras, maintenance, reboot, and with `UPDATE=` an update through the controller (Decisions 12, 15). It runs by hand, not in CI, and never on a real tablet.
- `agent-android/scripts/emulator-qr.ts` sets up a wiped emulator from a setup code, through Android's own setup screens: the download, the app's answers to Android, device owner, the kiosk. It hands Android the QR code's contents (`ScanQr.java`), so it leaves out the scanner, the Wi-Fi and Google's own setup app, which a tablet with Google Play may use. By hand too.

### Decisions

1. **Two Gradle modules.** `core` is the protocol in plain Kotlin, a port of `packages/agent-core`, tested without Android. `app` is everything that touches the tablet.
2. **Secrets are encrypted with an Android Keystore key directly**, about 25 lines, instead of with EncryptedSharedPreferences, which is deprecated.
3. **The service type is `systemExempted|camera`**, not `dataSync`. Android 15 stops `dataSync` services after 6 hours a day and doesn't let them start at boot. `systemExempted` is meant for device owners. Android before 14 doesn't have it: there the service runs as `camera`.
4. **`targetSdk` is 36, not 37.** Android 17 puts the local network, and so the controller, behind a permission for apps that target it.
5. **Debug builds are `testOnly`** and leave factory reset, safe boot and debugging alone, so a trial on a real tablet can be undone over USB. They may also use a plain-HTTP controller. Release builds do neither.
6. **`android.maintenancePin` is `pbkdf2:<iterations>:<base64 salt>:<base64 SHA-256 hash>`**, made in the browser when the PIN is set in the panel's **Settings**, or by `hash-pin`. A PIN has 6 to 12 digits. Five wrong PINs block the prompt for 5 minutes.
7. **One camera at a time.** Asking for the other one meanwhile answers `busy`.
8. **`network.ssid` is usually `null`**: Android only tells apps that have location access. `cpuTempC` is always `null`.
9. **`agent.update` is reported only by a device owner that isn't `testOnly`.** Android installs `testOnly` apps only from adb, so debug builds can't update themselves. `-PtestOnly=false` builds one that can, for the emulator test; its device owner can't be removed without wiping the emulator. Tablets set up with the first 0.1.0 release builds don't report it and need one more factory reset.
10. **The kiosk reopens itself** whenever the app has died, whatever ended it. Otherwise the tablet would show whatever was open before, such as Settings or Android's own launcher. `PanelkeeperApp` does it: when the app's process starts on a tablet that is set up, and half a second later there is no kiosk, it opens one, and the kiosk starts the service. It doesn't wait for Android to restart the service, because Android 11 to 13 may take an app that has just died for an idle one and stop its service instead, which would keep the agent away too. Android always starts the process: at once to tell the device owner that lock task ended, or for the service if that message doesn't come, which is so on Android 11 and when the app died during maintenance. For the service, Android waits a second or two, and four times longer after each further death soon after: almost two minutes by the fourth.
11. **The APK checksum in QR codes comes from the uploaded APK** (`controller/src/apk.ts`); there is no setting to keep in step.
12. **The instrumented tests are a script** (`agent-android/scripts/emulator-test.ts`) that drives the app through a real controller, instead of on-device JUnit. It tests more of the chain.
13. **Kiosk pages may use plain HTTP; the controller may not.** A Homey dashboard is usually `http://<Homey's address>/…`, so the app allows plain HTTP. In release builds the agent itself refuses a controller address that isn't HTTPS (`AgentOptions.allowPlainHttp`).
14. **Android checks updates, not the agent.** The agent checks the download's sha256 but not its Ed25519 signature: Android 12 has no Ed25519 without a new library, and Android only installs an update signed with the app's own certificate (`release.jks`), which is a stronger check. The controller refuses an upload with another certificate (409), and Android refuses an older `versionCode`.
15. **No rollback on Android.** Android can't put an app back without system privileges, so a release that installs but can't connect leaves the tablet without remote control until it's factory reset. The emulator test's `UPDATE=` tries an update from one debug build to another, both built with `-PtestOnly=false`; a release `.pkupdate` can't be tried that way (Android won't install it over a debug build, and a release build refuses the test's plain-HTTP controller). So try the release's commit on the emulator, then deploy the release to one tablet first.
16. **The `versionCode` is the time of the last commit, in minutes since 1970** (`git log -1 --format=%ct` / 60). It grows with every commit in any clone, shallow or fresh, so a new repository or a CI checkout can't build what Android takes for an older app. Without git history, as in a source archive, it is 1, and `pnpm release:android` refuses to release that. `-PversionCode` and `-PversionName` build a newer copy of the app for the emulator test (`2000000000`, near Android's limit of 2100000000).
17. **Rotation locks the kiosk activity's orientation** (`requestedOrientation`), not the system's `USER_ROTATION` setting, which a device owner can't set without `WRITE_SETTINGS`. `"90"` turns the picture 90° clockwise on the panel, like `linux.rotation`: on a tablet whose natural orientation is landscape that is reverse portrait (`core/Config.kt` `orientationFor`). The natural orientation comes from the display mode's size. `"auto"`, the default, leaves the tablet's own auto-rotate in charge. Android 16 ignores locked orientations on large screens for apps targeting SDK 36, so the manifest sets `PROPERTY_COMPAT_ALLOW_RESTRICTED_RESIZABILITY`; that opt-out ends with `targetSdk` 37 (Decision 4).
18. **Video is encoded from the same pictures the JPEGs are made of**: CameraX turns them upright and they are copied into the hardware encoder, instead of the camera drawing on the encoder's surface. That costs some copying, but the picture needs no rotating in OpenGL, and JPEG and H.264 viewers share one open camera. `camera.h264` is only reported with a hardware encoder; on the emulator, which has none, the software one counts.
19. **No person detection on the tablet.** The app doesn't report `camera.detect`, so with `where` "auto" the controller watches its camera instead (`03-controller.md` Decision 24). MediaPipe's object detector (Apache-2.0) on the CameraX pictures would fit if it is added.
20. **A camera's picture is turned by CameraX**, by adding `cameras.<id>.rotation` to the target rotation that already turns it upright for the screen. That turns JPEGs and H.264 alike, without copying. CameraX turns a rear camera's picture by (sensor − target) and a front camera's by (sensor + target), so turning it further clockwise is target − r for the rear camera and target + r for the front. A new rotation takes effect at once on the open camera, and so does a turn of the screen, which a display listener reports (a half turn doesn't change the activity's configuration, so that wouldn't tell); the video encoder starts again at the new size. Not checked on a tablet.
21. **The app's own screens follow `docs/design.md` §6**: connecting, a problem, a page that didn't load, and the maintenance PIN are night-coloured full-screen views (`kiosk/StatusView.kt`, `kiosk/PinPad.kt`), not plain text and a system dialog. A page that didn't load says why in plain words (`core/Words.kt`, the same list as the Linux agent's), when it tries again, and has a *Try now* button; `kiosk.error` still carries the WebView's own message. The PIN pad stays open after a wrong PIN and says how many tries are left; it closes by itself when no key is pressed for a minute, as it covers the page. The launcher icon is adaptive: the mark on teal, with a one-colour layer for themed icons.
22. **Maintenance pauses the kiosk's screen policies.** A technician in Settings doesn't touch the kiosk, so `display.screenTimeoutS` would switch the screen off under them: the timeout waits during maintenance and counts from its end. Starting maintenance turns the screen on, and a config that arrives meanwhile (every reconnect resends it) leaves the status bar open; the end of maintenance closes it again (Decision 28). Android's timers stand still while the tablet sleeps, so an end that is overdue comes when the screen is switched on. A `display.setPower` command still works.
23. **A package that can't be unhidden stays on the list of hidden ones**, is reported in `config.applied`, and is tried again with the next config, instead of being forgotten while still hidden. Android's `setApplicationHidden` answers `false` when nothing changed, so the app asks `isApplicationHidden` afterwards.
24. **The agent never follows a redirect from the controller.** Its HTTPS check (Decision 13) only sees the first request, and every request carries the setup code or the panel's secret: a redirect to `http://` would send them in plain text. A controller behind a proxy that redirects is given its final address instead.
25. **Saved secrets that can't be read don't crash the app.** A keystore that lost its key, or a damaged value, makes `Store` log it and answer null. Lost credentials show *Set up again* on the panel; the value stays saved, in case the keystore comes back after a restart. Credentials that can't be saved after enrolling leave the agent connected until the app restarts, and the panel says *Panel not saved*: the setup code is spent, so trying again wouldn't help. A crash would repeat at every start of the home app, and a release build can't be factory reset from Settings.
26. **A setup code saved while the agent is still enrolling replaces the agent**, so a corrected one from `dev-provision.sh` takes effect without a restart. An agent that has enrolled keeps going; `SetupActivity` refuses a new setup code then.
27. **The PIN lockout is kept in the store**, so a reboot doesn't give five more tries (Decision 6). It is a wall-clock time, as uptime starts again at boot; if the clock is set back, the lockout still ends at most 5 minutes from then.
28. **The status bar can be shown, but not pulled down.** While the kiosk is locked, Android ignores `setStatusBarDisabled` and goes by the lock task features: `LOCK_TASK_FEATURE_SYSTEM_INFO` gives the bar its time, battery and connection, while the notification shade and quick settings, with their way to Android's Settings, need `LOCK_TASK_FEATURE_NOTIFICATIONS`, which the app never sets. `setStatusBarDisabled(true)` covers the moments the kiosk isn't locked, such as at boot, whatever the config says; only maintenance lifts it. The page starts below the bar, and a black screen hides the bar but keeps its room, so the page isn't laid out again each time. The seven corner taps count from below the bar, whose touches go to Android. Not checked on a tablet.
29. **A page's full screen is a view over the page, inside the kiosk.** A WebView only grants a page full screen, such as a camera stream's, if the app shows the view it hands over (`onShowCustomView`, `onHideCustomView`); `kiosk/WebViewController.kt` puts it right over the page and under the app's own screens. So the kiosk stays locked, and a black screen, the seven corner taps, screen pictures and remote touch work as on the page. The view is one pixel shorter than the page, because some WebViews (109, on an Android 13 that was never updated) only tell the page that full screen began or ended once its size changes. The page isn't loaded again when full screen ends. It ends when the page says so, when something else is loaded, and with Back or Escape, as not every page has a button for it; otherwise Back does nothing in the kiosk. With `android.statusBar` the status bar stays visible, as the config asks for it.
30. **On Android 17, a tablet on the controller's own network is set up over USB, not by QR code.** Android 17 keeps apps that target it off the local network unless they hold `ACCESS_LOCAL_NETWORK`, and the download service that fetches the app during QR setup doesn't: 17.0 and 17.1 don't ask for the permission, 17.2 does but isn't granted it. Its connections just time out, so the controller never hears from the tablet, and Android shows *Getting ready for work setup…* for 10 to 15 minutes and then an error without a reason. Nothing in the QR code or the app can change that: the app isn't there yet. **Add a panel** says so (`03-controller.md` Decision 44). A controller on another network than the tablet's works, as does Android 16, and so does the app itself, which targets 36 (Decision 4). A proxy in the QR code's Wi-Fi settings would lift the block, but the download would then go through that proxy, and the setting would stay on the tablet.
