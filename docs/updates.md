# Updating the tablets

Tablets only install updates signed with your own keys. There is no update server, and nobody else can
put software on your tablets.

```mermaid
flowchart LR
  A["The released software<br>or your own build"] -->|"your keys sign it"| B[".pkupdate file"]
  B -->|"uploaded"| C["Controller<br>checks the signature"]
  C -->|"Install"| D["Tablets<br>check it again, install"]
```

## The short way: one command

1. Update the controller first ([Getting started](getting-started.md#update-it)).
2. On the **Updates** page, under **Get the tablet software**, choose **Show the command**. Run it on a
   computer with Docker, **in the folder that has your `panelkeeper-keys`**. It signs the software that
   belongs to the controller's version and uploads it. The command works once, for a day.
3. Choose **Install…** at the update, and pick the panels. Install on one first and see that it comes
   back, above all with Android ([below](#android-tablets)).

Tablets that are offline get it when they come back.

<img src="images/updates.png" alt="The Updates page: a notice that one panel doesn't run the newest update, Get the tablet software with Show the command, uploaded updates with Install and Delete, and recent installs" width="720">

## What happens on a Linux tablet

A tablet checks the update's checksum and signature, unpacks it next to the running version and
switches over. If the update changes the tablet's system files, the kiosk restarts and the screen
goes blank for a few seconds. If the new version can't reach the controller within 60 seconds, the
kiosk doesn't stay up, or the power goes during the switch, the tablet goes back to the version
before by itself, and **Recent installs** says why. The tablet refuses a version it already runs,
an update over 1 GB, and any update while it has less than 600 MB free.

To go back on purpose, install the older update again: any signed version can be installed. Only
the admin can install an older version than a tablet runs; an API token can't.

Ubuntu's security updates, and Google Chrome's, install themselves (unattended-upgrades); they are
not part of Panelkeeper's updates.

## Your keys

The first command makes them, in `panelkeeper-keys`. Back that folder up somewhere private (a password
manager is fine), and never put it on the controller.

| File | What | In a checkout |
| --- | --- | --- |
| `signing.key` | Signs every update (Ed25519). The controller and the Linux tablets only take what it signed | `secrets/signing.key` |
| `release.jks`, `keystore.properties` | The Android app's key and its password. Android only updates an app with one signed by the same key | `agent-android/secrets/release.jks`, `agent-android/keystore.properties` |

The controller trusts the key of the first command it sees, and no other after that.
`PK_ARTIFACT_PUBLIC_KEY` in its settings names a key yourself, and then that one counts.

### If you lose a key

- **`signing.key`**: Linux tablets accept no more updates until a new public key is put on each of them
  over SSH (`/opt/panelkeeper/update-key.pem`), or they are installed again. Android tablets aren't
  affected. For a new key, run `docker compose exec panelkeeper forget-update-key`, move what is left
  of `panelkeeper-keys` but the Android files out of the folder, and run a new command there. (With
  `PK_ARTIFACT_PUBLIC_KEY` in the settings: put the new key's there.)
- **`release.jks` or `keystore.properties`**: every Android tablet needs a factory reset and a new
  setup. Remove them on the **Panels** page first and delete the uploaded Android updates; then the
  controller takes an app with a new key.

---

# Building updates yourself

For a changed Panelkeeper, or if you would rather build than run the released software. The rest of
this page needs a checkout of the repo with Node.js 24 and pnpm (`corepack enable && pnpm install`).

## Your keys, in a checkout

To keep the keys the command made, copy them to the places in the table above. To make them here
instead:

**The update signing key** (Ed25519), for all updates:

```sh
pnpm signing-key
```

It writes `secrets/signing.key` if there is none and prints the controller's
`PK_ARTIFACT_PUBLIC_KEY=ed25519:…` line ([deploy/README.md](../deploy/README.md)). The controller
refuses uploads signed with any other key; without that setting it takes the key of the first Docker
command. Every Linux agent tarball you build carries the public
half (`/opt/panelkeeper/update-key.pem`), and a Linux tablet checks each update against the key it
was installed with, so make this key before you build the installer.

**The Android app's signing key**, for the Android app:

```sh
pnpm android-key
```

It writes `agent-android/secrets/release.jks` and `agent-android/keystore.properties`. Android only
updates an app with one signed by the same certificate.

## Linux tablets

```sh
pnpm release:linux
```

builds the agent and the tablet's system files from the checked-out commit and writes
`agent-linux/dist/panelkeeper-linux-<version>.pkupdate`, signed with `secrets/signing.key`
(`PK_SIGNING_KEY` points elsewhere). It refuses uncommitted changes, unless `--allow-dirty`. The
version is the agent's version and the commit, such as `0.5.0-1a2b3c4`.

Then, in the admin page, open **Updates** and choose the file under **Or upload an update you built**. It
uploads at once, and a dialog asks which panels to install it on (those not already on it are
ticked): **Install**. Tablets that are offline get it when they come back. An update that is
already uploaded has an **Install…** button under **Uploaded updates**.

`pnpm update:tablets` does all of it at once, for Linux and Android tablets alike (see below):
build, sign, upload, and install on every tablet that is online. `--linux` or `--android` keeps to
one platform; `--device <name>` picks tablets, online or not, and builds only for their platforms.
The Linux agent is built from what is in your checkout right now, committed or not; the Android app
needs everything committed. A platform that fails to build or install doesn't stop the other; a
token the controller refuses stops both. It needs the controller's address (`--controller`, or
`PK_CONTROLLER_URL` in `deploy/local.env` or the environment) and asks once for an API token
(admin page → **Settings → Homey and other apps**), which it keeps next to your signing key, in
`secrets/controller-token`. A Linux build of uncommitted changes is versioned
`<version>-<commit>-dirty-<time>`, and the command deletes older such uploads from the controller.

## Android tablets

```sh
pnpm release:android
```

builds the app, signs it with your Android key, and writes
`agent-android/dist/panelkeeper-android-<version>.pkupdate` (`--out` writes it elsewhere), signed
with your update key (`PK_SIGNING_KEY` points elsewhere). It needs a git checkout and no
uncommitted changes. Upload and install it like a Linux update, or run
`pnpm update:tablets --android`, which builds it and installs it on the Android tablets. The newest
uploaded Android app sets the certificate on the controller: the QR codes for new tablets use it,
and an app signed with another certificate is refused.

Android installs the update in the background.

> [!CAUTION]
> An Android update **can't go back**: an app version that installs but can't reach the controller
> leaves the tablet out of reach until a factory reset. Before you release a change, try it on an
> emulator (`agent-android/README.md`, the emulator test with `UPDATE=`). That test updates one
> debug build of your checkout to another, so it checks the code, not the release file: install a
> new release on one tablet before the others.

## Building updates with GitHub Actions

If you keep a fork of Panelkeeper on GitHub, its **Tablet updates** workflow can build and sign
updates there instead of on your computer. It signs with your keys, so first add them to your fork
as repository secrets (**Settings → Secrets and variables → Actions**), from the checkout where you
made them. With the GitHub CLI:

```sh
gh secret set PK_SIGNING_KEY < secrets/signing.key
# Only for Android tablets:
base64 -w0 agent-android/secrets/release.jks | gh secret set PK_ANDROID_KEYSTORE
gh secret set PK_ANDROID_KEYSTORE_PROPERTIES < agent-android/keystore.properties
```

(On Windows, without `base64`: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("agent-android\secrets\release.jks")) | gh secret set PK_ANDROID_KEYSTORE`
in PowerShell.)

Then, in the fork's **Actions** tab, pick **Tablet updates → Run workflow**, or run
`gh workflow run tablet-updates.yml -f platform=both` (or `linux` or `android`). It builds the
commit at the tip of the branch you pick, versioned as a build of that commit on your computer
would be. When it is done, download the `.pkupdate` files from the run (**Artifacts**, or
`gh run download`) and upload them on the **Updates** page. The run's summary shows the public half
of the key it signed with, which must match the controller's `PK_ARTIFACT_PUBLIC_KEY`. To try the
workflow before you add any secrets, tick **Use throwaway keys**: it builds with keys made for that
run, which no tablet or controller accepts.

Before you do this, consider:

- Anyone who can push to the fork or run its workflows can sign updates that your tablets install.
  Keep it a repository only you can write to.
- Your keys are then also stored by GitHub, besides your backup. Keep the backup: GitHub never
  shows a secret again.
- The updates themselves aren't secret. Anyone who can see the fork can download them, which
  gives them nothing they couldn't build from the code.
- It only builds updates. A Linux installer still has to be built on your computer (from a tarball
  built with your key), as in [installer-linux/README.md](../installer-linux/README.md).
