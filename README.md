# Panelkeeper

Self-hosted management for wall-mounted tablets: kiosk screens you set up once and then run from a
web page and from [Homey](https://homey.app), on your own network, without a cloud service.

![The Panels page: four tablets, each with its live screen, battery, brightness, the page it shows and its software version](docs/images/panels.png)

- **Set up a tablet in minutes:** a USB installer turns an x86-64 tablet into a Linux kiosk, and an
  Android tablet sets itself up from a QR code.
- **See and control every tablet** from the admin page: what it shows, brightness and a night
  schedule, battery and Wi-Fi, its screen live, remote touch and keys, its cameras.
- **Homey integration:** tablets as Homey devices with Flow cards, camera pictures or live video,
  and a motion sensor from person detection on the tablet's camera.
- **Signed updates** for the tablets, built and signed by you; Linux tablets undo an update that
  fails by themselves.

<table>
  <tr>
    <td width="66%"><img src="docs/images/panel-overview.png" alt="A panel's Overview tab: the live screen with cameras to pick from, the screen's brightness for now and its schedule for the day, and a health verdict per part"></td>
    <td width="34%"><img src="docs/images/phone-overview.png" alt="The same page on a phone"></td>
  </tr>
  <tr>
    <td>A panel's page: its live screen (or a camera), brightness and schedule, health.</td>
    <td>It works on a phone too.</td>
  </tr>
</table>

## How it fits together

```
 ┌────────────┐   REST + SSE    ┌──────────────────────┐   WebSocket, opened    ┌─────────────────────┐
 │ Homey app  │ ──────────────► │ Controller           │ ◄──── by the tablet ── │ Linux tablet        │
 └────────────┘                 │ Docker, on your LAN  │                        │ (agent + Chrome)    │
 ┌────────────┐   Browser       │ SQLite · updates     │ ◄───────────────────── ├─────────────────────┤
 │ Admin page │ ──────────────► │ enrollment · relay   │                        │ Android tablet      │
 └────────────┘                 └──────────────────────┘                        │ (device-owner app)  │
                                                                                └─────────────────────┘
```

Homey, browsers and tablets only talk to the controller; nothing talks to a tablet directly, and
tablets open no network ports.

**Status:** 0.2, the first public release. It runs every day on the tablets it was built for (a Dell
Venue 11 Pro on Linux, a Galaxy Tab A7 on Android; [docs/hardware.md](docs/hardware.md)), but
expect rough edges, and breaking changes between minor versions while at 0.x
([CHANGELOG.md](CHANGELOG.md)).

## Try it

With Node.js 24 and git:

```sh
git clone https://github.com/thomassidor/panelkeeper && cd panelkeeper
corepack enable && pnpm install
pnpm demo           # http://127.0.0.1:8470, password: panelkeeper
```

The demo runs the real controller with three simulated tablets, in memory. Nothing is saved, and
Ctrl+C ends it. The screenshots in these docs are of the demo.

## Use it

You need:

- a machine on your LAN that runs Docker (a NAS, a mini PC, a Raspberry Pi 4 or 5);
- a name for the controller with a publicly trusted HTTPS certificate (it can be a name that only
  works on your LAN);
- a computer with git and Node.js 24, to make your signing keys and build what goes on the tablets.

Then follow the guides in order:

1. [docs/getting-started.md](docs/getting-started.md): from nothing to a tablet on the wall, step by
   step. Start here.
2. [deploy/README.md](deploy/README.md): running the controller (image
   `ghcr.io/thomassidor/panelkeeper`), HTTPS, settings, backups.
   [deploy/synology.md](deploy/synology.md) does it on a Synology NAS.
3. [installer-linux/README.md](installer-linux/README.md) and
   [agent-android/README.md](agent-android/README.md): setting up tablets.
4. [homey-app/README.md](homey-app/README.md): the Homey app.
5. [docs/updates.md](docs/updates.md): your signing keys, and updating the tablets.

Read [SECURITY.md](SECURITY.md) before you put the controller on a network you share: it explains
what the controller assumes and who can do what.

## Documentation

| If you want to…                              | Read                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Set it up                                    | [Getting started](docs/getting-started.md), then the guides it links to                          |
| Know which tablets work                      | [Hardware](docs/hardware.md)                                                                     |
| Fix something that doesn't work              | [Getting started → When something doesn't work](docs/getting-started.md#when-something-doesnt-work) |
| Script it, or connect something else         | [The REST API](docs/03-controller.md#3-rest-api-apiv1-for-homey-app-and-scripts)                 |
| Understand how it works                      | The design, below                                                                                |
| Change the code                              | [CONTRIBUTING.md](CONTRIBUTING.md); for coding agents, [AGENTS.md](AGENTS.md)                     |

The design is in [`docs/`](docs): [architecture](docs/01-architecture.md),
[protocol](docs/02-protocol.md), [controller](docs/03-controller.md),
[Linux agent and installer](docs/04-agent-linux.md), [Android agent](docs/05-agent-android.md),
[Homey app](docs/06-homey-app.md) and [roadmap](docs/07-roadmap.md). Each ends with the decisions
made along the way, and why. The visual identity (mark, colours, type, the screens on the tablets)
is in [docs/design.md](docs/design.md), with mock-ups in [docs/identity.html](docs/identity.html)
and the mark's SVG sources in [assets/brand/](assets/brand/).

## How it is built

| Folder                                        | What                                                                    |
| --------------------------------------------- | ----------------------------------------------------------------------- |
| [`controller/`](controller)                   | Node.js/TypeScript service, admin page, REST API; the Docker image      |
| [`agent-linux/`](agent-linux)                 | The Linux tablets' agent (Node.js, systemd)                             |
| [`installer-linux/`](installer-linux)         | Ubuntu autoinstall USB builder, and the tablets' system files           |
| [`agent-android/`](agent-android)             | Kotlin device-owner app: agent and kiosk in one                         |
| [`homey-app/`](homey-app)                     | Homey SDK v3 app                                                        |
| [`packages/protocol/`](packages/protocol)     | The wire protocol: TypeScript types and JSON Schemas                    |
| [`packages/agent-core/`](packages/agent-core) | The protocol half of an agent, shared by the Linux agent and simulator  |
| [`packages/detect/`](packages/detect)         | Person detection (YOLOX-Nano on ONNX Runtime)                           |
| [`tools/simulator/`](tools/simulator)         | Simulated tablets, for development and tests                            |
| [`deploy/`](deploy)                           | The compose file, settings template and deployment guides               |

## Contributing

Bug reports, hardware reports and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md).
`pnpm check` runs what CI runs for the TypeScript parts.

## Licence

[Apache License 2.0](LICENSE). Panelkeeper includes and installs third-party software under its own
licences: [NOTICE](NOTICE).
