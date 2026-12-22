# Getting started

From nothing to a tablet on the wall that you manage from the admin page and from Homey. Plan an
hour for the controller and the first tablet.

## What you need

- **A machine on your LAN that runs Docker**, for the controller: a NAS, a mini PC, a Raspberry Pi
  4 or 5.
- **A name for the controller with a publicly trusted HTTPS certificate**, such as
  `panelkeeper.home.example.com` with a Let's Encrypt certificate. It can be a name that only works
  on your LAN ([deploy/README.md](../deploy/README.md#https)). Tablets refuse self-signed
  certificates and certificates from a CA of your own.
- **A computer with git, Node.js 24 and pnpm** (`corepack enable`), to make your keys and build what
  goes on the tablets. Building the Linux installer needs Linux or WSL2; the Android app needs JDK
  17 and the Android SDK.
- **Tablets**: x86-64 ones for Linux, or Android 11 and newer ([hardware.md](hardware.md)).
- **Homey Pro** (optional).

Words used here: the **controller** is the server you run in Docker; a **panel** is a tablet it
manages; a **setup code** is a one-time code that lets a new tablet join; an **update** is a
`.pkupdate` file you build and sign yourself.

## 1. Try it

```sh
git clone https://github.com/thomassidor/panelkeeper && cd panelkeeper
corepack enable && pnpm install
pnpm demo
```

This runs a controller with three simulated tablets, in memory, at <http://127.0.0.1:8470>
(password `panelkeeper`). Nothing is saved; Ctrl+C ends it. Click around: everything below works
on the demo too, except setting up a real tablet.

## 2. Make your keys

```sh
pnpm signing-key    # the update signing key; prints PK_ARTIFACT_PUBLIC_KEY=…
pnpm android-key    # only for Android tablets: the app's signing key
```

Tablets only take updates signed with these, so make them before the first tablet.

> [!WARNING]
> **Back them up now** ([updates.md](updates.md)): `secrets/signing.key`,
> `agent-android/secrets/release.jks` and `agent-android/keystore.properties`. They are
> gitignored, and without them you can't update your tablets.

## 3. Run the controller

Follow [deploy/README.md](../deploy/README.md) (or [deploy/synology.md](../deploy/synology.md) on a
Synology NAS):

1. the compose file, and `controller.env` with your address (`PK_PUBLIC_URL`), the admin password
   hash and `PK_ARTIFACT_PUBLIC_KEY` from step 2;
2. a reverse proxy in front of it with the certificate, passing WebSockets through;
3. `docker compose up -d`.

Then open the address in a browser (no certificate warning) and log in. The **Panels** page has a
**Get started** list that ticks itself off as you go.

## 4. Add a tablet

Each tablet joins with a setup code from **Panels → Add a panel**. Choose the type of tablet and a
name, then **Create setup code**. The code works for 24 hours and for one tablet (**More options**
changes both); it is shown only once.

<img src="images/add-panel-linux.png" alt="Add a panel, for a Linux tablet: the form, and below it the steps and the four PK_ values to put in the installer's .env" width="720">

**Linux:** the page shows four `PK_…` values. Put them, with your SSH key and the tablet's Wi-Fi
(unless it uses a network cable), in the installer's `.env`, build a USB installer, run the VM test, boot the tablet from the stick,
hold a finger on the screen to confirm that it may erase the disk, and wait until it powers off.
Turn it on again: it shows up online. [installer-linux/README.md](../installer-linux/README.md) has
every step.

**Android:** first run `pnpm release:android` and upload the result on the **Updates** page: the
QR code makes the tablet download the app from your controller, so the page warns until there is
one. Then factory reset the tablet, create a setup code with type **Android tablet** and the Wi-Fi
details, tap the tablet's welcome screen six times, and scan the QR code.
[agent-android/README.md](../agent-android/README.md) has every step.

Until you choose a page for it, a new tablet shows the controller's welcome page:

<img src="images/welcome.png" alt="The welcome page a new tablet shows: Panel ready. This tablet is enrolled." width="480">

## 5. Choose what it shows

Open the panel from the **Panels** page. It has three tabs.

**Overview** says whether the panel is all right, and shows its screen live, or one of its cameras.
Turn on **Touch** to tap and type on the panel from the browser; it is off whenever the page opens,
so a stray click doesn't press anything. **Screen** turns the screen on or off and sets the
brightness for now (not saved), and shows today's brightness schedule. **Health** has a verdict for
the battery, Wi-Fi, software, storage and temperature. Rare actions (maintenance mode, reboot) are
under **More**.

**Settings** is where everything that is saved lives: the start page (a Homey dashboard, Home
Assistant, any web page), zoom, rotation, when the screen turns off, brightness and a night
schedule, whether the brightness follows the sun and the light in the room, which camera watches for people, the time zone, and the Linux or Android options. Each
setting saves as you change it, and reaches the tablet within seconds, or when it comes back online.

<img src="images/panel-settings.png" alt="A panel's Settings tab: a list of sections on the left, and settings as rows with the control on the right" width="720">

**Activity** is the panel's history by day: what it reported, and who changed what. Below it is the
panel's own log, to copy or download when something goes wrong.

<img src="images/panel-activity.png" alt="A panel's Activity tab: a timeline of events such as an update installed, came online, applied settings" width="720">

## 6. Homey

Install the Panelkeeper app on Homey ([homey-app/README.md](../homey-app/README.md)). In the admin
page, **Settings → Homey and other apps**, make a token and copy the address shown there:

<img src="images/settings.png" alt="The Settings page: General, with the clock; Homey and other apps, with the address to copy, a token name field and Create token; below it About this controller" width="720">

Enter both in the Homey app's settings (**Test and save**), then add the tablets as devices
(**Devices → + → Panelkeeper → Panel**). They get an on/off switch for the screen, dimming, battery
and charging, the screen as a picture, each camera as a picture or as live video, and a motion
sensor when person detection is on. Flow cards change the page, brightness and more.

## 7. Keep them up to date

Build an update from your checkout, upload it on the **Updates** page and install it on the panels
you pick. [updates.md](updates.md) has the commands; `pnpm update:tablets` does it all in one go.

<img src="images/updates.png" alt="The Updates page: a notice that one panel doesn't run the newest update, the upload card, uploaded updates with Install and Delete, and recent installs" width="720">

## When something doesn't work

| What you see                                                        | What to do                                                                                                                                                                                         |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The container stops at once; its log says `panelkeeper: …`          | A setting is missing or wrong, and the line says which: often `PK_ARTIFACT_PUBLIC_KEY` (run `pnpm signing-key`) or an `http://` `PK_PUBLIC_URL`. Fix `controller.env` and start it again        |
| `unable to open database file`                                      | The `data/` folder isn't writable by uid 1000: `sudo chown 1000:1000 data` ([deploy/README.md](../deploy/README.md#1-settings))                                                                    |
| `Failed to load …/controller.env`                                   | The file is missing, or has a hidden `.txt` extension                                                                                                                                              |
| The login page doesn't take your password                           | Check the whole `scrypt:…` line from `hash-password` is in `controller.env`. `hash-password` wants at least 10 characters. After wrong passwords the page says how long to wait                     |
| A tablet enrolls (it shows in the list) but never comes online      | The reverse proxy doesn't pass WebSockets: add the `Upgrade` and `Connection` headers ([deploy/README.md](../deploy/README.md#https))                                                              |
| Android setup fails after scanning the QR code                      | The certificate isn't publicly trusted, the controller isn't reachable from the tablet's Wi-Fi, or no Android app is uploaded on **Updates**                                                       |
| The Linux installer shows why it can't go on, then powers off       | It needs the internet (`archive.ubuntu.com` and `dl.google.com`) before it erases anything. Use a USB Ethernet adapter if the Wi-Fi card isn't supported ([hardware.md](hardware.md))             |
| An upload on **Updates** is refused: not signed with your key       | The controller's `PK_ARTIFACT_PUBLIC_KEY` doesn't match the `secrets/signing.key` you built with                                                                                                   |
| Live video doesn't play in Homey                                    | Homey connects straight to the controller's host on port 8554, by `PK_PUBLIC_URL`'s name. Allow 8554 from Homey ([deploy/README.md](../deploy/README.md#network))                                  |
| A panel's settings show *refused*                                   | The tablet couldn't apply a setting; the reason is next to it. Its **Activity** tab and log say more                                                                                               |

Still stuck? Open an issue with what you did, what you expected, and the panel's log from its
**Activity** tab (check it for anything private first).
