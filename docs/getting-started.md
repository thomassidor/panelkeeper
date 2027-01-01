# Getting started

From nothing to a tablet on the wall that you manage from a web page. Plan an hour, of which about
half is waiting for downloads. You type a few commands; you don't need to be a developer.

Only want to look first? [Try the demo](../README.md#try-it): one command, nothing is saved.

## What you need

- **A computer at home that stays on and runs Docker**, for the controller: a NAS, a mini PC, a
  Raspberry Pi 4 or 5. `docker compose version` must say 2.23.1 or newer, and nothing else may use
  its port 443. (On a Synology NAS, or with a reverse proxy of your own: do
  [deploy/README.md](../deploy/README.md) instead of steps 1 and 2, then go on with step 3.)
- **A tablet**: one with Android 11 or newer, or an x86-64 one (a Windows tablet, for example) that
  becomes a Linux kiosk. **Setting it up erases everything on it.** [hardware.md](hardware.md) says
  which ones work.
- For a Linux tablet also a **USB stick** of 4 GB or more, and usually a USB keyboard to start the
  tablet from it.

Words used here: the **controller** is the server you run in Docker; a **panel** is a tablet it
manages; a **setup code** lets one new tablet join.

## 1. Get a name for the controller

Tablets only trust a controller with a real HTTPS certificate, and a certificate needs a name.
[DuckDNS](https://www.duckdns.org) gives you one for free:

1. Sign in there, type a name under **domains** and choose **add domain**. Yours is then
   `<your name>.duckdns.org`.
2. Put the controller computer's address **on your home network** (such as `192.168.1.10`) in
   **current ip**, and choose **update ip**. Give the computer a fixed address in your router, so it
   stays right.
3. Keep the page open: the next step needs the **token** at the top.

Choose a name you can keep: every tablet stores it when it is set up, and has to be erased and set up
again if it changes. The address behind the name may change.

The name leads to an address that only exists in your home, so nobody outside can reach the
controller, and you open nothing in your router. A domain of your own works too: point a name at the
same address, and see `example.env` in the next step.

## 2. Start the controller

On the computer with Docker, in a terminal:

```sh
mkdir panelkeeper && cd panelkeeper
curl -fsSLO https://raw.githubusercontent.com/thomassidor/panelkeeper/main/deploy/https/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/thomassidor/panelkeeper/main/deploy/https/example.env -o .env
```

Open `.env` in an editor (`nano .env`) and fill in four lines: the name, the DuckDNS token, your
email address (for Let's Encrypt, which makes the certificate) and your time zone. Then:

```sh
docker compose up -d
docker compose logs panelkeeper
```

The log shows an address and a one-time code:

```
============================================================
  Panelkeeper is running. To choose the admin password:

    1. open   https://yourname.duckdns.org
    2. enter  k7mr-w2xd-94tq

  The code works once, until the controller restarts.
============================================================
```

The certificate takes a minute or two the first time; until then the browser warns.

## 3. Choose your password

Open the address, enter the code and choose a password. Only someone who can read the log can do
this, so nobody else on your network can take the controller before you do.

<img src="images/first-visit.png" alt="Welcome to Panelkeeper: the one-time code from the controller's log, a new password twice, and Save and log in" width="480">

You are now on the **Panels** page. Its **Get started** list first checks that tablets can reach the
controller. When it says *Tablets can reach Panelkeeper at …*, go on; otherwise it says what is wrong
([what to do](#when-something-doesnt-work)).

## 4. Prepare the tablet's software

Choose **Panels → Add a panel**, the type of tablet and, for a Linux tablet, a name. Then choose
**Show the command**, and run it on any computer with [Docker](#docker-on-your-computer), in a folder
you keep.

The command makes **signing keys of your own** in a folder `panelkeeper-keys`, the first time. Your
tablets will only ever take software signed with them.

> [!WARNING]
> **Back up `panelkeeper-keys` now**, somewhere private; a password manager is fine. The keys are not
> on the controller, and without them you can't update your tablets. Run later commands in the same
> folder.

<img src="images/add-panel-linux.png" alt="Add a panel, for a Linux tablet: the name, Show the command, and below it the command to copy and the three steps that follow" width="720">

- **Android:** it signs the app and uploads it to your controller. That takes a minute, and you need
  it only once, not for each tablet. The page then goes on by itself.
- **Linux:** it asks for the tablet's Wi-Fi, time zone and keyboard, downloads Ubuntu (about 3 GB,
  once) and makes `panelkeeper-installer.iso`. Keep that file private: it holds the setup code and the
  Wi-Fi key. Delete it when the tablet is set up.

### Docker on your computer

The computer that runs the controller has Docker already, so you can run the command there. On a PC
or a Mac, install [Docker Desktop](https://docs.docker.com/get-started/get-docker/), start it, and use
Terminal on a Mac or PowerShell on Windows. If a Linux computer says *permission denied … docker.sock*,
put `sudo` in front of the command.

## 5. Set up the tablet

> [!CAUTION]
> This erases everything on the tablet.

**Android:**

Does the tablet run Android 17 (**Settings → About tablet**)? Then set it up
[over USB](../agent-android/README.md#set-a-tablet-up-over-usb): Android 17 can't download the app from a
controller on your own network. With any other version:

1. Reset the tablet to factory settings. When it starts, stay on the first (welcome) screen.
2. On **Add a panel**, type a name and the tablet's Wi-Fi, and choose **Create setup code**. You see a
   QR code.
3. Tap the same empty spot on the tablet's welcome screen six times. It opens a QR scanner: scan the
   code, and accept what it asks. Below the steps, **Add a panel** says when the tablet downloads the
   app.

**Linux:**

1. Write `panelkeeper-installer.iso` to the USB stick with
   [balenaEtcher](https://etcher.balena.io/).
2. Start the tablet from the stick
   ([how](../installer-linux/README.md#start-the-tablet-from-the-stick)).
3. After a minute or two it names the disk it will erase. Hold a finger on the screen for 3 seconds.
   It installs for 10 to 20 minutes, then powers off.
4. Take the stick out and turn the tablet on.

Within a minute or two the tablet shows *Panel ready*, and it is *online* on the **Panels** page:

<img src="images/welcome.png" alt="The welcome page a new tablet shows: Panel ready. This tablet is added." width="480">

## 6. Choose what it shows

Open the panel from the **Panels** page, and on its **Settings** tab type the address of the page it
should show: a Homey dashboard, Home Assistant, any web page. The tablet changes within seconds. You
are done; hang it on the wall.

The same tab has the brightness, zoom, rotation and more. Under **Brightness**, let the panel follow the
sun, and if it has a light sensor the lamps in its room, or set hours of your own. Each setting saves as you
change it, and a tablet that is off gets it when it comes back.

<img src="images/panel-settings.png" alt="A panel's Settings tab: a list of sections on the left, and settings as rows with the control on the right" width="720">

**Overview** shows the panel's screen live, or one of its cameras, and whether it is all right. Turn
on **Touch** there to tap and type on the panel from the browser. **Activity** is its history, with its
own log below.

<img src="images/panel-activity.png" alt="A panel's Activity tab: a timeline of events such as an update installed, came online, applied settings" width="720">

---

## Use it from your phone and other computers

Open the same address on any phone or computer on your home network. From elsewhere, use a VPN to
your home (many routers have one built in). **Don't forward port 443 or 8554 from the internet**
([SECURITY.md](../SECURITY.md)).

## Connect Homey (optional)

You need a Homey Pro. Install the
[Panelkeeper app](https://homey.app/a/com.thomassidor.panelkeeper/) on it, from the Homey App Store. In the admin page, **Settings → Homey and other apps**, make a token and copy the address shown there:

<img src="images/settings.png" alt="The Settings page: General, with the clock; Homey and other apps, with the address to copy, a token name field and Create token" width="720">

Enter both in the Homey app's settings (**Test and save**), then add the tablets as devices
(**Devices → + → Panelkeeper → Panel**). They get an on/off switch for the screen, dimming, battery
and charging, pictures and live video, and a motion sensor when person detection is on. What else it
does, and its Flow cards: [homey-app/README.md](../homey-app/README.md).

## Update it

**The controller**, in the `panelkeeper` folder:

```sh
docker compose pull && docker compose up -d
```

The tablets reconnect by themselves within seconds, and you log in again. This follows the 0.5.x
releases. For 0.6 and later, read the [changelog](../CHANGELOG.md), then change `0.5` in
`docker-compose.yml` (twice).

**The tablets**, after the controller: on **Updates → Get the tablet software**, show the command and
run it in the folder with `panelkeeper-keys`. It uploads what belongs to your controller's version;
choose **Install…** at it and pick the panels. More about it, and what happens when an update goes
wrong: [updates.md](updates.md).

<img src="images/updates.png" alt="The Updates page: a notice that one panel doesn't run the newest update, Get the tablet software with Show the command, uploaded updates with Install and Delete, and recent installs" width="720">

## Back it up, and restore it

Back up two folders:

- `panelkeeper` on the controller's computer: your settings (`.env`), and `data` with everything the
  controller knows. It puts a safe copy of its database in `data/backups` every day.
- `panelkeeper-keys`: your keys.

To restore, on the same computer or a new one:

1. Put the `panelkeeper` folder back. If it runs, stop it first: `docker compose down`.
2. In it, take the newest copy from `data/backups`, and remove what belonged to the old database:

   ```sh
   sudo cp data/backups/panelkeeper-<date>.db data/panelkeeper.db
   sudo rm -f data/panelkeeper.db-wal data/panelkeeper.db-shm
   ```

3. On a new computer, change the address at DuckDNS to its own (step 1).
4. `docker compose up -d`. The tablets come back by themselves; they need no new setup.

## When something doesn't work

`docker compose logs panelkeeper` shows what the controller says, and `docker compose logs proxy` what
the part with the certificate says.

| What you see                                                   | What to do                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker compose` says *put … in .env*                          | That line in `.env` is still empty. Is the file called `.env`, next to `docker-compose.yml`?                                                                                                                                                                                                                       |
| *port is already allocated*, or *address already in use*       | Something else on that computer uses port 443, often its own web page or another reverse proxy. Use [the setup for your own proxy](../deploy/README.md)                                                                                                                                                             |
| The controller keeps restarting                                | Its log names every setting that is missing or wrong. Fix them in `.env`, then `docker compose up -d`                                                                                                                                                                                                              |
| The browser can't find the address                             | Look at DuckDNS whether the name has the computer's address at home. Some routers block names that lead to a home address (*DNS rebind protection*): make an exception there for your name                                                                                                                         |
| The browser warns about the certificate                        | Wait two minutes and reload. If it stays, `docker compose logs proxy` says why; mostly the DuckDNS token is wrong. Tablets refuse such an address too, and also self-signed certificates and those of a CA of your own                                                                                              |
| The code isn't accepted                                        | Every start makes a new one: use the last one in the log. No code in the log? Then there is a password already                                                                                                                                                                                                     |
| You forgot the password                                        | `docker compose exec panelkeeper forget-password`, then `docker compose restart panelkeeper`; its log has a new code                                                                                                                                                                                               |
| **Get started** says tablets can't get through                 | With your own reverse proxy: it must pass WebSockets on ([deploy/README.md](../deploy/README.md#https))                                                                                                                                                                                                           |
| The command: *Can’t reach …*                                   | It says why. The computer must be on your home network, and find the same name                                                                                                                                                                                                                                     |
| The command: *the controller already trusts an update key*     | You ran it in another folder than the first time. Go to the one with `panelkeeper-keys`                                                                                                                                                                                                                            |
| Android stops after scanning the QR code, or times out         | **Add a panel** says how far it got. *No tablet has asked for the app yet*: with Android 17, set it up [over USB](../agent-android/README.md#set-a-tablet-up-over-usb). Else the tablet can't reach the controller from that Wi-Fi, or its certificate isn't trusted: open the address on a phone on the same Wi-Fi. Android only says so after 10 to 15 minutes |
| Trying the QR code again                                       | Reset the tablet to factory settings first. The code still works until a tablet is added with it; if the page is closed, make a new one                                                                                                                                                                            |
| The QR code doesn't work on this tablet at all                 | Install the app [over USB](../agent-android/README.md#set-a-tablet-up-over-usb)                                                                                                                                                                                                                                    |
| The Linux tablet doesn't start from the stick                  | See [how to start it from the stick](../installer-linux/README.md#start-the-tablet-from-the-stick)                                                                                                                                                                                                                |
| The Linux installer says why it can't go on, then powers off   | Nothing was erased. Mostly it isn't online: check the Wi-Fi name and password you typed, or use a USB network adapter if it doesn't know the Wi-Fi card ([hardware.md](hardware.md))                                                                                                                              |
| Live video doesn't play in Homey                               | Homey connects to port 8554 of the controller's computer itself: allow that in its firewall ([deploy/README.md](../deploy/README.md#network))                                                                                                                                                                     |
| A panel's settings show *refused*                              | The tablet couldn't apply a setting; the reason is next to it. Its **Activity** tab and log say more                                                                                                                                                                                                              |

Still stuck? [Open an issue](https://github.com/thomassidor/panelkeeper/issues) with what you did, what
you expected, and the log (check it for anything private first).

## Other ways to do it

- A reverse proxy of your own, every setting, the network: [deploy/README.md](../deploy/README.md). On
  a Synology NAS: [deploy/synology.md](../deploy/synology.md).
- Building the tablets' software yourself, from a checkout: [updates.md](updates.md),
  [installer-linux/README.md](../installer-linux/README.md) and
  [agent-android/README.md](../agent-android/README.md).
