# Hardware

Panelkeeper has been tried on three tablets. Others should work if they meet the requirements below;
please tell us how yours does with a **Hardware report** issue, whether it works or not.

## Tested

| Tablet                                    | Platform                                      | Everything works                                                                                                     | Notes                                                                                                                                                               |
| ----------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dell Venue 11 Pro 7130 (Core i5-4300Y)    | Linux: Ubuntu Server 24.04 from the installer | Wi-Fi (Intel AC 7260), touch, backlight, both cameras with hardware H.264, battery level, charging and health         | Tried with BIOS A28 and Secure Boot on. The charge limit is set in the BIOS (Power Management → Primary Battery Charge Configuration → Custom, such as start 50 %, stop 80 %) and holds under Linux. Hung Windows-logo-up, it needs `linux.rotation` 180, and the front camera `rotation` 180 |
| Samsung Galaxy Tab A7 10.4 (SM-T500)      | Android 12, stock One UI                      | QR setup, kiosk, screen and brightness, screenshots, both cameras, remote touch and keys, updates | Turn on **Protect battery** (charges to 85 %) in Samsung's settings during maintenance; the app can't. Samsung no longer ships security updates for it |
| Samsung Galaxy Tab A9+ (SM-X216B)         | Android, stock One UI                         | QR setup, kiosk, screen and brightness, screenshots, both cameras, remote touch and keys, updates |                                                                                                                                                        |

## What a tablet needs

**Linux** (the USB installer):

- x86-64 with 64-bit UEFI. Secure Boot can stay on.
- A Wi-Fi card the Ubuntu 24.04 installer has a driver for, or a USB Ethernet adapter for the
  install.
- About 4 GB of RAM and 20 GB of storage (what the VM test uses), mostly for Chrome.
- Intel graphics for hardware video encoding (VA-API). Other graphics work, with the camera's
  video encoded by the controller instead.

**Android:**

- Android 11 or newer, on the maker's own firmware, that can be set up as a fully managed device
  from a QR code (most tablets with Google services can).
- A factory reset: device-owner apps can only be set up on a tablet without accounts.

## Older tablets

- **Android 10 and older can't run the app.** Look for updates in the tablet's settings first: many
  that came with an older Android got 11 or later.
- **Their browser stops too.** A panel shows its page with Android System WebView, which is built from
  Chrome. New versions have ended for Android 9 and older, so pages that need a newer browser stop
  working there, and its security holes stay open:

  | Android | Last version                      |
  | ------- | --------------------------------- |
  | 8 and 9 | Chrome 138                        |
  | 7       | Chrome 119                        |
  | 6       | Chrome 106                        |
  | 5       | Chrome 95                         |
  | 4.4     | The one it came with: no updates  |

  Before Android 7.1.1, a tablet doesn't trust Let's Encrypt's certificates either.
- **As a browser only:** a kiosk browser app, such as Fully Kiosk Browser, can show a dashboard on an
  older tablet for as long as its WebView can. Panelkeeper doesn't know that tablet: no status,
  screenshots, cameras, brightness schedule or updates from the controller.
- **Community Android** (LineageOS or a generic system image) isn't supported. It needs an unlocked
  bootloader, a wrong step can leave the tablet unable to start, and each model has its own faults,
  often the camera. The drivers and firmware stay as old as the maker left them.
- **Linux on ARM tablets** (postmarketOS, Ubuntu Touch) isn't supported: the Linux agent and its
  installer are for x86-64. [Issue #23](https://github.com/thomassidor/panelkeeper/issues/23) collects
  ideas.

## Known limits

- **A tablet that lay flat for long** may say that it has no battery. Leave it on its charger for a
  while and look again before you give up on the battery; a swollen one must be replaced.
- **Wi-Fi on Linux tablets:** WPA2 Personal only (WPA2/WPA3 mixed mode works). The installer
  stores the WPA2 key derived from the passphrase, which a WPA3-only network can't use. No
  enterprise (802.1X) Wi-Fi. Android tablets get their Wi-Fi from the QR code as WPA, WEP or open.
- **Linux time zone:** the system clock's zone is set once, from `PK_TIMEZONE` in the installer's
  `.env`. The time zone in the controller still decides when the brightness schedule changes, but
  changing it doesn't change the tablet's system clock yet.
- **Screen off:** where the kernel has no backlight control (some panels, all VMs), "off" is a
  black overlay with the panel still lit.
- **32-bit UEFI** tablets (many cheap Atom ones) can't boot the Ubuntu installer.
- **AMD graphics:** the installer only adds Intel's video drivers.
- **Android 17 can't be set up by QR code** when the controller is on the same network as the tablet:
  its download service may not use the local network. [Over USB](../agent-android/README.md#set-a-tablet-up-over-usb)
  works, and so does everything after it.
- **Android setup** steps in `agent-android/README.md` are written for Samsung's One UI. Other
  makers' menus differ, and some firmware limits what a device owner may change.
