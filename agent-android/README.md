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
5. `scripts/dev-provision.sh https://panelkeeper.example.com <token> kitchen` (your controller's
   address, the token, and a name for the tablet).

`scripts/dev-remove.sh` undoes it.

## Set a tablet up by QR code

The tablet downloads the app from your controller while it sets itself up, so the controller needs
a publicly trusted certificate ([deploy/README.md](../deploy/README.md#https)).

Once:

1. `pnpm android-key` makes the app's signing key, and `pnpm signing-key` the update signing key,
   if you haven't made it yet. **Back up `agent-android/secrets/release.jks` and
   `agent-android/keystore.properties`**: without them, no tablet can be updated without a factory
   reset ([docs/updates.md](../docs/updates.md)).

For each release:

2. `pnpm release:android`, then upload the `.pkupdate` file on the controller's **Updates** page.
   The QR codes use the app uploaded last, and tablets already set up get it from there too: pick
   it and install. Try it on the emulator first (below): Android can't go back to the old version,
   so a release that can't connect needs a factory reset.

For each tablet:

3. Install the tablet's system updates, then factory reset it. Don't add an account.
4. In the controller: **Panels → Add a panel**, type **Android tablet**, with the Wi-Fi name and
   password.
5. Tap the tablet's first (welcome) screen six times, and scan the code.
6. In the controller, open the panel and press **Maintenance mode** on its Live tab, which lets you
   leave the kiosk for a few minutes. On a Samsung tablet, turn on **Protect battery** in Settings: the app can't.

Unlike the debug app, this one blocks USB debugging and factory reset from Settings. To get rid of
it, factory reset from the recovery menu.

## Emulator test

`scripts/emulator-test.ts` tries out everything the app does on an emulator enrolled in a throwaway
controller (`pnpm demo`) with `scripts/dev-provision.sh`, and, with `UPDATE=`, an update to a newer
build. The top of the file says how to run it.
