# Linux USB installer

Turns an x86-64 tablet into a Panelkeeper kiosk: Ubuntu Server 24.04, Google Chrome full-screen
under `sway`, and the Panelkeeper agent, set up without any questions. It was tested on the Dell
Venue 11 Pro 7130; [docs/hardware.md](../docs/hardware.md) says what other tablets need.

> [!CAUTION]
> **This installer ERASES THE INTERNAL DISK of the machine it boots on.** It asks first: a
> screen names the disk and waits until you **hold a finger on the screen (or any key or mouse
> button) for 3 seconds**. Without that it powers off after 10 minutes and erases nothing. It
> erases the largest internal disk, never a removable or USB disk or an SD card, and exactly the
> disk it showed.
> Still, **unplug any other drives first**, check the name on the screen before you confirm, and
> keep the stick away from computers you care about.

When it's done the tablet **powers off**. Pull out the stick and turn it on: it boots to the kiosk
and shows up online in the controller. Powering off, rather than rebooting, means a stick left in
can't start the install (and the wipe) again.

## What you need

- A Linux machine or WSL2 (Ubuntu) with `python3`, `openssl` and `xorriso`:
  `sudo apt install xorriso`
- A checkout of this repo with Node.js 24 and pnpm (`corepack enable`, `pnpm install`)
- Your update signing key: `pnpm signing-key`, once, before building anything for a tablet
  ([docs/updates.md](../docs/updates.md)). Tablets installed from this stick only take updates
  signed with it.
- The Ubuntu Server 24.04 ISO (`ubuntu-24.04.x-live-server-amd64.iso`) from
  <https://releases.ubuntu.com/24.04/>
- A USB stick of 4 GB or more, and balenaEtcher or Rufus
- Network during the install: it downloads packages and Google Chrome, and checks that
  `archive.ubuntu.com` (port 80) answers before it erases anything; it also needs `dl.google.com`.
  A network that only allows a proxy won't do. Wi-Fi from `.env` works if the installer has a
  driver for the tablet's card; a USB Ethernet adapter always works. If the installer finds no
  Wi-Fi card at all, it leaves Wi-Fi out of the installed system too.

## Build a stick (method A, the default)

1. In the admin page: **Panels → Add a panel**, type **Linux tablet**, a name, **Create setup
   code**. Copy the four `PK_…` values it shows (the setup code is single use and works for 24
   hours; it is shown only once).

   <img src="../docs/images/add-panel-linux.png" alt="Add a panel for a Linux tablet, with the four PK_ values to copy" width="640">

2. Build the agent with its Node runtime (downloads the pinned Node 24 release from nodejs.org once,
   checks its SHA-256):
   ```sh
   pnpm --filter @panelkeeper/agent-linux build --fetch-node
   ```
3. `cp installer-linux/.env.example installer-linux/.env` and fill it in: the four values from
   step 1, the tablet's Wi-Fi (leave it out for a tablet on a network cable only), a host name, and
   your SSH public key for the admin account. One
   `.env` per tablet (`--env <file>` picks another). `build.sh` checks the values and says which
   one is wrong.
4. Build the ISO:
   ```sh
   cd installer-linux
   ./build.sh --iso ~/Downloads/ubuntu-24.04.5-live-server-amd64.iso
   ```
   This writes `out/panelkeeper-installer.iso`. It contains the enrollment token and the Wi-Fi
   key, if any, so keep it private and delete it when the tablet is enrolled.
5. Before the first stick with a new build, run the VM test (below).
6. Flash `out/panelkeeper-installer.iso` with balenaEtcher or Rufus (DD mode).
7. Boot the tablet from the stick, from its firmware's boot menu (F12 on Dell tablets, with a USB
   keyboard).
   After a minute or two a screen asks to confirm: hold a finger on it for 3 seconds. (If it
   can't get online or finds no internal disk, the screen says why instead, nothing is erased,
   and it powers off after 5 minutes.) Then leave it alone until it powers off (10–20 minutes),
   remove the stick, power on.

## Method B: stock ISO plus a CIDATA partition

If remastering the ISO fails:

1. `./build.sh --cidata` writes `out/cidata/`.
2. Flash the **stock** Ubuntu ISO to the stick.
3. Add a FAT32 partition of at least 128 MB labelled `CIDATA` in the free space after it (it
   holds the agent too; GNOME Disks, or
   `sudo fdisk` + `sudo mkfs.vfat -n CIDATA /dev/sdX3`) and copy the contents of `out/cidata/` onto it.
4. Boot the tablet from the stick. The installer finds the config, asks
   *"Continue with autoinstall?"*: type `yes`. Then confirm the wipe as in method A.

## Test in a VM first (mandatory)

```sh
sudo apt install qemu-system-x86 qemu-utils ovmf xorriso curl openssh-client python3-yaml
sudo usermod -aG kvm $USER        # then restart WSL: wsl --shutdown
./test-vm.sh --iso ~/Downloads/ubuntu-24.04.5-live-server-amd64.iso
./test-vm.sh --iso ~/Downloads/ubuntu-24.04.5-live-server-amd64.iso --wifi   # over simulated Wi-Fi
./test-vm.sh --iso ~/Downloads/ubuntu-24.04.5-live-server-amd64.iso --update # then updates it, also with broken updates
./test-vm.sh --iso ~/Downloads/ubuntu-24.04.5-live-server-amd64.iso --cancel # nobody confirms: it must power off, disk untouched
```

It starts a throwaway controller, builds an installer for it, confirms the wipe by holding a key
(screenshot of the notice in `out/vm/confirm.png`), installs into a QEMU VM over Ethernet, boots
the result and checks that it comes online, shows the controller's welcome page and can be
rotated, all within 20 minutes of starting. It ends with `PASS` and a screenshot in
`out/vm/screen.png`. `--keep` leaves the VM running
(`ssh -i ~/.cache/panelkeeper-test-vm/ssh_key -p 2222 pkadmin@127.0.0.1`).

Each full run keeps the system it installed. `--saved` (instead of `--iso`) boots a copy of it and
enrolls it with the new controller, which skips building and installing: minutes faster when you
work on what comes after the install, such as `./test-vm.sh --saved --update`. It doesn't test
the installer, so a full run must still pass before an installer goes on a USB stick.

## The installed system

| What | Where |
| --- | --- |
| Agent | `panelkeeper-agent.service`, user `panelkeeper`, `/opt/panelkeeper/current` → `releases/<version>` (bundled `node` + `agent.mjs`) |
| Kiosk | `panelkeeper-kiosk.service`, user `kiosk`, `sway` + Google Chrome on tty1 (config written by `/opt/panelkeeper/bin/kiosk-config` at each start, with the keyboard layout from `/etc/default/keyboard`); DevTools on 127.0.0.1:9222 only |
| Updater | `panelkeeper-update.path` → `panelkeeper-update.service`, root, `/opt/panelkeeper/lib/update.py`; the last outcome is in `/var/lib/panelkeeper-updater/result.json`. `panelkeeper-update-recover.service` finishes or undoes a switch the power cut short |
| Power saving | `panelkeeper-power.service`, root, `/opt/panelkeeper/lib/power.py`; to turn parts off, see [Decision 20](../docs/04-agent-linux.md#decisions) |
| Status page | <http://127.0.0.1:8471> (local only), shown until the controller sends a URL |
| Credentials | `/etc/panelkeeper/device.json` (mode 600) |
| Config, rotation, zoom | `/var/lib/panelkeeper/` (`config.json`, `kiosk.env`) |
| Logs | `journalctl -u panelkeeper-agent -u panelkeeper-kiosk -u panelkeeper-update -u panelkeeper-power` |

SSH in as `PK_ADMIN_USER` with your key (no passwords); `sudo` works without one. There is no
console password: if the key is lost, reinstall. `PK_SSH=lan` in `.env` allows SSH only from
private addresses (your LAN), and `PK_SSH=off` turns it off: then a tablet that goes wrong can
only be fixed by reinstalling, unless it runs remote commands as root
([Decision 36](../docs/04-agent-linux.md#decisions)). Security updates and Chrome updates install
nightly, with a reboot at 03:30 when one needs it. Sleep is disabled, and the power and suspend
keys do nothing.

Updates to Panelkeeper itself come from the controller's **Updates** page
([docs/updates.md](../docs/updates.md)).

To move a tablet to another controller or re-enroll it, reinstall: the enrollment is part of the install.
