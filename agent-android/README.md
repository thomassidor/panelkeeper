# Android agent

The app that turns an Android tablet into a panel: a device-owner kiosk for Android 11 and newer.
How it works: [docs/05-agent-android.md](../docs/05-agent-android.md). What tablets it suits:
[docs/hardware.md](../docs/hardware.md).

The steps below name Samsung's menus (One UI, as on the tested Galaxy Tab A7); other makers' menus
differ.

## Build

Needs JDK 17 or newer and the Android SDK with `platforms;android-37.2` and `build-tools;37.0.0`.
Put the SDK's path in `local.properties` (`sdk.dir=/path/to/android-sdk`; on Windows
`sdk.dir=C\:/Android/sdk`) or in `ANDROID_HOME`.

```
./gradlew :app:assembleDebug     # the app, in app/build/outputs/apk/debug
./gradlew :core:test ktlintCheck # tests and style
```

## Try it on a tablet over USB

This uses the debug app, which can be taken off again without a factory reset. You need `adb` on
the PATH (Android SDK platform-tools).

1. Connect the tablet to the Wi-Fi it will use.
2. Remove every account: **Settings → Accounts and backup → Manage accounts**. Remove the screen
   lock too.
3. Turn on USB debugging: tap **Settings → About tablet → Software information → Build number**
   seven times, then **Settings → Developer options → USB debugging**. Plug it in and allow the
   computer.
4. In the controller: **Panels → Add a panel**, type **Android tablet**. Open **Setting it up over
   USB instead?** below the QR code and copy the code there (`pk_enr_…`).
5. `./gradlew :app:assembleDebug`, then
   `scripts/dev-provision.sh https://panelkeeper.example.com <token> kitchen` (your controller's
   address, the token, and a name for the tablet: letters, digits, `.`, `_` and `-`, no spaces).
   Set `ADB` if `adb` isn't on the PATH.

The debug app also accepts a plain `http://` controller, such as `pnpm demo`.
`scripts/dev-remove.sh` undoes it.

**Add a panel** only makes a code once the controller has an Android app, which this debug app isn't.
On a controller without one, such as the demo, make the code with an API token (the demo prints one;
else **Settings → Homey and other apps**) and take the `token` from the answer:

```sh
curl https://panelkeeper.example.com/api/v1/enrollment-tokens \
  -H 'Authorization: Bearer <API token>' -H 'Content-Type: application/json' \
  -d '{"label":"kitchen","platform":"android"}'
```

## Set a tablet up by QR code

[Getting started](../docs/getting-started.md) has the whole way. The tablet downloads the app from your
controller while it sets itself up, so the controller needs a publicly trusted certificate, and the
app. There are two ways to put it there, once and for each release:

- **The Docker command** that **Add a panel** and **Updates** show: it signs the released app with your
  own key and uploads it ([docs/updates.md](../docs/updates.md)).
- **Build it from a checkout**: `pnpm signing-key` and `pnpm android-key` make your keys, if you have
  none, and `pnpm release:android` the `.pkupdate` file to upload on **Updates** (it refuses
  uncommitted changes). Try a change on the
  emulator first (below): Android can't go back to the old version, so a release that can't connect
  needs a factory reset.

**Back up your keys** (`panelkeeper-keys`, or `agent-android/secrets/release.jks` and
`agent-android/keystore.properties`): without them, no tablet can be updated without a factory reset.
The QR codes use the app uploaded last, and tablets already set up get it from there too: install it
on them from the **Updates** page.

For each tablet:

1. Look up the tablet's Android version (**About tablet**). With Android 17, and the controller on the
   same network as the tablet, the QR code can't work: [set it up over USB](#set-a-tablet-up-over-usb).
   Else install its system updates, unless they bring Android 17, and factory reset it. Don't add an
   account.
2. In the controller: **Panels → Add a panel**, type **Android tablet**, a name, and the Wi-Fi
   name and password (leave them empty for a wired tablet; the password goes only into the QR
   code). **Create setup code** shows the QR code; click it to show it full screen. While the
   controller has no Android app, the page shows the command for it instead:

   <img src="../docs/images/add-panel-android-form.png" alt="Add a panel, Android tablet, before the app is there: First, once: the Android app, with the command to run" width="560">

3. Tap the same spot on the tablet's first (welcome) screen six times, and scan the code. The
   tablet joins the Wi-Fi, downloads the app from your controller, sets it up as device owner and
   shows up online. Below the steps, the page says when the tablet asks for the app and when it has
   it. A tablet that can't reach the controller keeps trying for 10 to 15 minutes before Android says
   that it failed; then factory reset it and scan the code again, or go on over USB.
4. In the controller, open the panel and choose **More → Maintenance mode for 10 min**, which opens
   Android's Settings and lets you leave the kiosk for that long. On a Samsung tablet, turn on **Protect battery** in Settings:
   the app can't. If you set a maintenance PIN (6 to 12 digits) in the panel's **Settings**, seven quick taps in the
   top-left corner of the tablet ask for it, for five minutes in Settings.

Unlike the debug app, this one blocks USB debugging and factory reset from Settings. To get rid of
it, factory reset from the recovery menu. On a Galaxy Tab A7: connect it to a computer with a USB
cable, hold **volume down** and the power button until it restarts, then **volume up** and the power
button until the menu shows.

## Set a tablet up over USB

For a tablet with Android 17, or another that Android won't set up with the QR code. It becomes the same panel, with the same app,
but keeps the maker's apps, which QR setup turns off. You need a computer with `adb` (Android SDK
platform-tools), and the app on the controller, as for the QR code.

1. Factory reset the tablet and go through Android's own setup. Connect it to the Wi-Fi it will use, and
   skip everything else: no Google or other account, no screen lock.
2. Turn on USB debugging: tap **Build number**, in Settings under **About tablet**, seven times, then
   **Developer options → USB debugging**. Plug it in and allow the computer.
3. In the controller: **Panels → Add a panel**, type **Android tablet**, a name, **Create setup code**,
   and open **Setting it up over USB instead?**. Download the app there, and run the three commands in
   the folder with it.

The tablet shows the kiosk, and is online on the **Panels** page. If not:

- *Not allowed to set the device owner because there are already some accounts*: remove them in
  Settings, or factory reset the tablet and skip the account this time.
- Nothing happens after the last command: run the last two again, and read what they answer.
- *Setup failed* on the tablet: the text below it says why, and it tries again by itself.

The app blocks USB debugging as soon as the last command gets through, as after setup by QR code. So a
wrong address or a code that was used or has expired can't be corrected over USB: factory reset the
tablet from the recovery menu (above) and start again with a new code.

## Emulator test

`scripts/emulator-test.ts` tries out everything the app does on an emulator enrolled in a throwaway
controller (`pnpm demo`) with `scripts/dev-provision.sh`, and, with `UPDATE=`, an update to a newer
debug build. The top of the file says how to run it. It needs:

- an emulator image without Google Play (the test uses `su`), running as `emulator-…`;
- a camera in the emulator for the camera steps (start it with `-camera-front emulated` and a
  window, and on Android 12 with `-camera-back emulated` too), or expect those steps to fail;
- `ffmpeg` on the PATH for the live video steps, and an image that has Google's dialer for the
  hidden apps step, or expect those to fail;
- `PK_DEMO_DEVICES=0` for the demo, or the test may pick the demo's simulated Android tablet;
  the emulator reaches the demo at `PK_PUBLIC_URL=http://10.0.2.2:8470`;
- `PK_RTSP_PORT=18554` for the demo, or another free port: the emulator itself uses 8554.

Try a change on Android 12 as well as on a newer version, as they behave differently. Two things go
wrong now and then without a fault in the app: `dev-provision.sh` says that there are already some
accounts on a new Android 15 or 16 emulator (wipe it and start again), and the *power button* step
fails on Android 15 (run it again with `ONLY=`). A computer without KVM can run the emulator on a
GitHub Actions runner, which has it.

`ONLY=<regex>` runs only the steps whose names match.

`scripts/emulator-qr.ts` tries the setup by QR code instead, on an emulator that was never set up. The
top of the file says how. On Android 17, give the demo an address outside the emulator's own network
(`PK_HOST=0.0.0.0 PK_PUBLIC_URL=http://<the computer's address>:8470`, not `10.0.2.2`), or the download
fails, as it does on a tablet.
