# Panelkeeper

Self-hosted management for wall-mounted tablets: kiosk screens you set up once and then run from a
web page and from [Homey](https://homey.app), on your own network, without a cloud service.

- **Set up a tablet in minutes:** a USB installer turns an x86-64 tablet into a Linux kiosk, and an
  Android tablet sets itself up from a QR code.
- **See and control every tablet** from the admin page: what it shows, brightness and a night
  schedule, battery and Wi-Fi, its screen live, remote touch and keys, its cameras.
- **Homey integration:** tablets as Homey devices with Flow cards, camera pictures and live video,
  and a motion sensor from person detection on the tablet's camera.
- **Signed updates** for the tablets, built and signed by you; Linux tablets undo an update that
  fails by themselves.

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

The demo runs the real controller with three simulated tablets, in memory.

## Use it

You need a machine on your LAN that runs Docker, a name for the controller with a publicly trusted
HTTPS certificate (it can be LAN-only), and a computer to build what goes on the tablets.

1. [docs/getting-started.md](docs/getting-started.md): from nothing to a tablet on the wall.
2. [deploy/README.md](deploy/README.md): running the controller (image
   `ghcr.io/thomassidor/panelkeeper`), HTTPS, settings, backups.
3. [installer-linux/README.md](installer-linux/README.md) and
   [agent-android/README.md](agent-android/README.md): setting up tablets.
4. [homey-app/README.md](homey-app/README.md): the Homey app.
5. [docs/updates.md](docs/updates.md): your signing keys, and updating the tablets.

Read [SECURITY.md](SECURITY.md) before you put the controller on a network you share: it explains
what the controller assumes and who can do what.

## How it is built

| Folder                                    | What                                                                |
| ----------------------------------------- | ------------------------------------------------------------------- |
| [`controller/`](controller)               | Node.js/TypeScript service, admin page, REST API; the Docker image  |
| [`agent-linux/`](agent-linux)             | The Linux tablets' agent (Node.js, systemd)                         |
| [`installer-linux/`](installer-linux)     | Ubuntu autoinstall USB builder, and the tablets' system files       |
| [`agent-android/`](agent-android)         | Kotlin device-owner app: agent and kiosk in one                     |
| [`homey-app/`](homey-app)                 | Homey SDK v3 app                                                    |
| [`packages/protocol/`](packages/protocol) | The wire protocol: TypeScript types and JSON Schemas                |
| [`packages/detect/`](packages/detect)     | Person detection (YOLOX-Nano on ONNX Runtime)                       |
| [`tools/simulator/`](tools/simulator)     | Simulated tablets, for development and tests                        |

The design is in [`docs/`](docs): [architecture](docs/01-architecture.md),
[protocol](docs/02-protocol.md), [controller](docs/03-controller.md),
[Linux agent and installer](docs/04-agent-linux.md), [Android agent](docs/05-agent-android.md),
[Homey app](docs/06-homey-app.md) and [roadmap](docs/07-roadmap.md). Each ends with the decisions
made along the way, and why.

Design: the visual identity (mark, colours, type, the screens on the tablets) is described in
[docs/design.md](docs/design.md), with mock-ups of every screen in
[docs/identity.html](docs/identity.html); the mark's SVG sources are in [assets/brand/](assets/brand/).

## Contributing

Bug reports, hardware reports and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md).
`pnpm check` runs what CI runs for the TypeScript parts.

## Licence

[Apache License 2.0](LICENSE). Panelkeeper includes and installs third-party software under its own
licences: [NOTICE](NOTICE).
