# Getting started

From nothing to a tablet on the wall that you manage from the admin page and from Homey. Plan an
hour for the controller and the first tablet.

## What you need

- **A machine on your LAN that runs Docker**, for the controller: a NAS, a mini PC, a Raspberry Pi.
- **A name for the controller with a publicly trusted HTTPS certificate**, such as
  `panelkeeper.home.example.com` with a Let's Encrypt certificate. It can be a name that only works
  on your LAN ([deploy/README.md](../deploy/README.md#https)).
- **A computer with git, Node.js 24 and pnpm** (`corepack enable`), to make your keys and build what
  goes on the tablets. Building the Linux installer needs Linux or WSL2; the Android app needs JDK
  17 and the Android SDK.
- **Tablets**: x86-64 ones for Linux, or Android 11 and newer ([hardware.md](hardware.md)).
- **Homey** (optional).

## 1. Try it

```sh
git clone https://github.com/thomassidor/panelkeeper && cd panelkeeper
corepack enable && pnpm install
pnpm demo
```

This runs a controller with three simulated tablets, in memory, at <http://127.0.0.1:8470>
(password `panelkeeper`). Nothing is saved; Ctrl+C ends it.

## 2. Make your keys

```sh
pnpm signing-key    # the update signing key; prints PK_ARTIFACT_PUBLIC_KEY=…
pnpm android-key    # only for Android tablets: the app's signing key
```

Tablets only take updates signed with these. **Back them up now**: [updates.md](updates.md).

## 3. Run the controller

Follow [deploy/README.md](../deploy/README.md): the compose file, `controller.env` with your
address, admin password hash and `PK_ARTIFACT_PUBLIC_KEY`, a reverse proxy with the certificate.
Then open the address and log in.

## 4. Add a tablet

**Linux:** build a USB installer with the tablet's Wi-Fi and a setup code from the admin page
(**Panels → Add a panel**, type **Linux tablet**), boot the tablet from it, hold a finger on the
screen to confirm that it may erase the disk, and wait until it powers off. Turn it on again: it
shows up online.
[installer-linux/README.md](../installer-linux/README.md) has the details. Run the VM test before
you put a new build on a stick.

**Android:** run `pnpm release:android` and upload the result on the **Updates** page (the setup
QR code needs it), factory reset the tablet, then **Panels → Add a panel**, type **Android
tablet**, with the Wi-Fi details, and scan the QR code from the tablet's welcome screen.
[agent-android/README.md](../agent-android/README.md) has the details.

## 5. Choose what it shows

Open the panel in the admin page. Its **Settings** tab sets the start page it shows (a Homey
dashboard, Home Assistant, any web page), brightness and a night schedule, when the screen turns
off, which camera watches for people, and more. Changes reach the tablet within seconds, or when it
comes back online. The **Overview** tab says whether it is all right, shows its screen live (turn on **Touch** to
tap and type on it) or a camera, and has its screen, brightness schedule and health at a glance; **Activity** has its
events, history and log.

## 6. Homey

Install the Panelkeeper app on Homey ([homey-app/README.md](../homey-app/README.md)). Make an API
token in the admin page (**Settings → Homey and other apps**), enter it with the controller's address in the
app's settings, then add the tablets as devices. They get an on/off switch for the screen, dimming,
battery and charging, the screen and camera as pictures, live video, and a motion sensor when person
detection is on. Flow cards change the page, brightness and more.

## 7. Keep them up to date

[updates.md](updates.md): build, sign and install updates from your checkout.
