<p align="center">
  <img src="assets/brand/mark.svg" width="88" height="88" alt="">
</p>

<h1 align="center">Panelkeeper</h1>

<p align="center">
  <strong>Self-hosted management for wall-mounted tablets.</strong><br>
  Turn a tablet into a wall panel for your Homey or Home Assistant dashboard, or any web page.<br>
  Run them all from one page and from <a href="https://homey.app">Homey</a>, on your own network, without a cloud service.
</p>

<p align="center">
  <a href="https://github.com/thomassidor/panelkeeper/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/thomassidor/panelkeeper/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/thomassidor/panelkeeper/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/thomassidor/panelkeeper?color=1F4E5F&label=release"></a>
  <a href="LICENSE"><img alt="Licence: Apache 2.0" src="https://img.shields.io/badge/licence-Apache%202.0-1F4E5F"></a>
</p>

<p align="center">
  <a href="#try-it">Try the demo</a> ·
  <a href="docs/getting-started.md">Get started</a> ·
  <a href="docs/hardware.md">Hardware</a> ·
  <a href="#documentation">Documentation</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/panels-dark.png">
  <img src="docs/images/panels.png" alt="The Panels page: four tablets, each with its live screen, battery, brightness, the page it shows and its software version">
</picture>

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Set up a tablet in minutes</strong><br>
      A USB installer turns an x86-64 tablet into a Linux kiosk. An Android tablet sets itself up
      from a QR code.
    </td>
    <td width="50%" valign="top">
      <strong>See and control every tablet</strong><br>
      What it shows, battery and Wi-Fi, its screen live, remote touch and keys, its cameras. The
      brightness follows the sun, the lamps in the room and your own hours.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <strong>Made for Homey</strong><br>
      <a href="homey-app/README.md">The Homey app</a> makes each tablet a device with Flow cards,
      camera pictures or live video, a dashboard widget, and a motion sensor from person detection on
      the tablet's camera.
    </td>
    <td valign="top">
      <strong>Signed updates</strong><br>
      One command signs them with your own keys; you install them from the admin page. A Linux tablet
      goes back by itself when an update fails.
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="73%"><img src="docs/images/panel-overview.png" alt="A panel's Overview tab: the live screen with cameras to pick from, the screen's brightness for now and its schedule for the day, and a health verdict per part"></td>
    <td width="27%"><img src="docs/images/phone-overview.png" alt="The same page on a phone"></td>
  </tr>
  <tr>
    <td>A panel's page: its live screen (or a camera), brightness and schedule, health.</td>
    <td>It works on a phone too.</td>
  </tr>
</table>

## How it fits together

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg">
  <img src="docs/images/architecture.svg" alt="The admin page, the Homey app and your scripts talk to the controller over HTTPS. The controller runs in Docker on your network. Linux and Android tablets each open a WebSocket to the controller.">
</picture>

Homey, browsers and tablets only talk to the controller. Nothing talks to a tablet directly, and
tablets open no network ports.

> [!NOTE]
> **Status: 0.5.** It runs every day on the tablets it was built for (a
> Dell Venue 11 Pro on Linux, a Galaxy Tab A7 on Android; [docs/hardware.md](docs/hardware.md)),
> but expect rough edges, and breaking changes between minor versions while at 0.x
> ([CHANGELOG.md](CHANGELOG.md)).

## Try it

With [Docker](https://docs.docker.com/get-started/get-docker/):

```sh
docker run --rm -it -p 127.0.0.1:8470:8470 ghcr.io/thomassidor/panelkeeper demo
```

Open <http://127.0.0.1:8470>; the password is `panelkeeper`. The demo runs the real controller with
three simulated tablets, in memory. Nothing is saved, and Ctrl+C ends it. The screenshots in these
docs are of the demo; the dashboards on its tablets are pictures.

## Use it

You need a computer at home that stays on and runs Docker (a NAS, a mini PC, a Raspberry Pi 4 or 5),
and a tablet you may erase. Plan an hour.

**[Getting started](docs/getting-started.md)** takes you from nothing to a tablet on the wall:

1. get a free name for the controller;
2. start it with Docker Compose, which gets the HTTPS certificate too;
3. choose your password in the browser;
4. run one command that signs the tablets' software with keys of your own;
5. set up the tablet, from a QR code (Android) or a USB stick (Linux);
6. choose the page it shows.

Then it says how to reach it from other devices, connect Homey, update, back up and restore. With a
reverse proxy of your own, or on a Synology NAS: [deploy/README.md](deploy/README.md).

> [!IMPORTANT]
> Read [SECURITY.md](SECURITY.md) before you put the controller on a network you share: it explains
> what the controller assumes and who can do what.

## Documentation

| If you want to…                              | Read                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Set it up                                    | [Getting started](docs/getting-started.md)                                                       |
| Know which tablets work                      | [Hardware](docs/hardware.md)                                                                     |
| Update the controller and the tablets        | [Getting started → Update it](docs/getting-started.md#update-it), [Updating the tablets](docs/updates.md) |
| Connect Homey                                | [The Homey app](homey-app/README.md)                                                             |
| Use your own reverse proxy, or a Synology NAS | [Running the controller](deploy/README.md), [Synology](deploy/synology.md)                      |
| Fix something that doesn't work              | [Getting started → When something doesn't work](docs/getting-started.md#when-something-doesnt-work) |
| Script it, or connect something else         | [The REST API](docs/03-controller.md#3-rest-api-apiv1-for-homey-app-and-scripts)                 |
| Understand how it works                      | The design, below                                                                                |
| Change the code                              | [CONTRIBUTING.md](CONTRIBUTING.md); for coding agents, [AGENTS.md](AGENTS.md)                     |

The design is in [`docs/`](docs): [architecture](docs/01-architecture.md),
[protocol](docs/02-protocol.md), [controller](docs/03-controller.md),
[Linux agent and installer](docs/04-agent-linux.md), [Android agent](docs/05-agent-android.md)
and [Homey app](docs/06-homey-app.md). Each ends with its design decisions and why they were made.
The visual identity (mark, colours, type, the screens on the tablets) is in
[docs/design.md](docs/design.md), with mock-ups in [docs/identity.html](docs/identity.html) and the
mark's SVG sources in [assets/brand/](assets/brand/). What's planned is in the
[issues](https://github.com/thomassidor/panelkeeper/issues).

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
| [`tools/tablets/`](tools/tablets)             | The tablet tool: signs the tablets' software, builds the USB installer  |
| [`deploy/`](deploy)                           | The Compose files, settings templates and deployment guides             |
| [`website/`](website)                         | The project's website                                                   |

## Contributing

Bug reports, hardware reports and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md).
`pnpm check` runs what CI runs for the TypeScript parts.

## Related projects

More free Homey apps by the same maker, for the same home.

<table>
<tr>
<td width="96"><a href="https://widgetkeeper.thomassidor.com/"><img src="docs/related/widgetkeeper.svg" width="80" alt="Widgetkeeper"></a></td>
<td><a href="https://widgetkeeper.thomassidor.com/"><b>Widgetkeeper</b></a>: Extra dashboard widgets for Homey Pro, made to sit naturally next to Homey's own: energy, climate, lights, cameras and more, on Homey's dashboards or on web dashboards in any browser.<br><i>Its web dashboards open in any browser, so they make a good screen for a Panelkeeper tablet.</i></td>
</tr>
<tr>
<td width="96"><a href="https://lightkeeper.thomassidor.com/"><img src="docs/related/lightkeeper.svg" width="80" alt="Lightkeeper"></a></td>
<td><a href="https://lightkeeper.thomassidor.com/"><b>Lightkeeper</b></a>: Control any lights from any remote, put them on a timer, and let them follow the colour of the day, without building a single Flow.<br><i>Lightkeeper makes the room's lights behave; the panel on the wall shows them and switches them.</i></td>
</tr>
</table>

## Licence

[Apache License 2.0](LICENSE). Panelkeeper includes and installs third-party software under its own
licences: [NOTICE](NOTICE).
