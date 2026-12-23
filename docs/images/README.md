# Screenshots

The screenshots in the guides are of `pnpm demo`: the real controller and admin page, with
simulated tablets. Their screens show made-up dashboards, pictures from
[tools/simulator/screens/](../../tools/simulator/screens/). Take the screenshots again when a
change alters a page they show.

How they were taken, so new ones match:

- `PK_DEMO_DEVICES=4 pnpm demo` (Kitchen, Hallway, Office, Bedroom), with `PK_SIGNING_KEY` pointing
  at a throwaway key so a signed Linux update could be uploaded and installed on some of them.
- Kitchen in Warsaw (52.2, 21.0), following the sun from 80% to 30%, and 5% from 23:00 to 06:00. Start
  pages set to plausible dashboards (`https://my.homey.app/dashboard/…`,
  `http://homeassistant.local:8123/lovelace/…`).
- A browser window of 1280 × 860 CSS pixels at device scale 2 (the phone shot: 390 × 844). Light
  theme, except `panels-dark.png`.
- The Panels pages cropped below the cards, and the empty page ground trimmed off the bottom of
  the others; the phone shot cropped below the live screen, so it lines up with the Overview in
  the README.
- `first-visit`, `add-panel-*` and `settings` are of a new, empty controller instead of the demo
  (`node --conditions=panelkeeper-source src/main.ts` in `controller/`, with a data folder of its own),
  with `PK_PUBLIC_URL=https://panelkeeper.home.example.com`.
- For `welcome`, which shows the controller's address, the demo ran with
  `PK_PUBLIC_URL=https://panelkeeper.home.example.com`, so it shows an address like a real one. Leave
  that out for the other pages: the simulated tablets connect to the address it
  gives them, so with it they go offline.

The Homey widget's two are not of `pnpm demo`: `homey-app/artwork/screenshots.sh` takes them of the
real widget, with Homey faked by `homey-app/artwork/screenshots.html`. Run it when the widget
changes.

Nothing private belongs in them: no real addresses, tokens or keys, and no computer names (the
simulator puts the computer's name in a panel's model, `Simulator (<name>)`; hide it).

| File                         | Shows                                                 | Used in                                       |
| ---------------------------- | ----------------------------------------------------- | --------------------------------------------- |
| `panels.png`                 | The Panels page                                       | README, 03-controller, website                |
| `panels-dark.png`            | The same in dark mode                                 | README and website, in dark mode              |
| `panel-overview.png`         | A panel's Overview tab                                | README, 03-controller, design, website        |
| `phone-overview.png`         | The Overview on a phone                               | README, website                               |
| `panel-settings.png`         | A panel's Settings tab                                | getting-started                               |
| `panel-activity.png`         | A panel's Activity tab                                | getting-started                               |
| `first-visit.png`            | Choosing the admin password on a new controller       | getting-started                               |
| `add-panel-linux.png`        | Add a panel, the command for a Linux tablet           | getting-started                               |
| `add-panel-android-form.png` | Add a panel, the command for the Android app          | agent-android/README                          |
| `updates.png`                | The Updates page with an update installed             | getting-started, updates                      |
| `settings.png`               | Settings: General, Homey and other apps, Admin password, About this controller | getting-started, homey-app/README             |
| `welcome.png`                | The welcome page a new tablet shows                   | getting-started, design                       |
| `homey-widget.png`           | The Homey app's Panels widget, showing the screens    | website, homey-app/README                     |
| `homey-widget-list.png`      | The same widget as a list, dark, one panel opened     | website                                       |
| `dimming-map.png`            | Choosing where a panel is, dark                       | website                                       |
| `dimming-room.png`           | *Adjust to the light in the room* and *Teach it this room*, dark | website                            |
| `dimming-overview.png`       | The Overview's Screen card at 19:40, dark             | website                                       |

The three `dimming-*.png` are of one panel, at a window width of 760 px and with the demo's clock at
19:40 on 15 December: in Amsterdam, 80% by day, 30% after dark, 5% from 23:00 to 06:00, taught 24 lux
with the lights on and 2 with them off, and reading 24. The website's chart of a day is drawn from
`brightnessPlan` and `roomBrightness` (`packages/protocol/src/schedule.ts`) with the same settings.

Not screenshots:

| File                                        | What                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `architecture.svg`, `architecture-dark.svg` | The diagram in the README, for GitHub's light and dark themes                                  |
| `dimming-day.jpg`, `-evening`, `-late`, `-night` | The kitchen dashboard at four times, for the website: [dashboards.html](../../tools/simulator/screens/README.md) at `#kitchen@12:30,off`, `@19:40`, `@21:45,off` and `@02:10,off` |
| `social-preview.png`                        | 1280 × 640, for the repository's social preview (GitHub: Settings → General → Social preview) |
| `social-preview.jpg`                        | The same at 1200 × 630, the website's link preview (`og:image`)                                |

The diagram is plain SVG in the colours of [docs/design.md](../design.md) §2; change both files
together. The social preview is the mark, the name and `panels.png` on the brand teal. The JPEG is the PNG
scaled to 1260 × 630, 30 px cropped off each side, at quality 88 (about 65 KB); make it again when
the PNG changes.
