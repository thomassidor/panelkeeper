# Screenshots

The screenshots in the guides are of `pnpm demo`: the real controller and admin page, with
simulated tablets showing a test pattern. Take them again when a change alters a page they show.

How they were taken, so new ones match:

- `PK_DEMO_DEVICES=4 pnpm demo` (Kitchen, Hallway, Office, Bedroom), with `PK_SIGNING_KEY` pointing
  at a throwaway key so a signed Linux update could be uploaded and installed on some of them.
- Start pages set to plausible dashboards (`https://my.homey.app/dashboard/…`,
  `http://homeassistant.local:8123/lovelace/…`) and a brightness schedule on Kitchen.
- A browser window of 1280 × 860 CSS pixels at device scale 2 (the phone shot: 390 × 844); the
  Panels pages cropped below the cards. Light theme, except `panels-dark.png`.
- For the pages that show the controller's address (`add-panel-*`, `settings`, `welcome`), the
  demo ran with `PK_PUBLIC_URL=https://panelkeeper.home.example.com`, so they show an address like
  a real one. Leave that out for the other pages: the simulated tablets connect to the address it
  gives them, so with it they go offline.

Nothing private belongs in them: no real addresses, tokens or keys, and no computer names (the
simulator puts the computer's name in a panel's model, `Simulator (<name>)`; hide it).

| File                         | Shows                                                 | Used in                                       |
| ---------------------------- | ----------------------------------------------------- | --------------------------------------------- |
| `panels.png`                 | The Panels page                                       | README                                        |
| `panels-dark.png`            | The same in dark mode                                 | (spare)                                       |
| `panel-overview.png`         | A panel's Overview tab                                | README                                        |
| `phone-overview.png`         | The Overview on a phone                               | README                                        |
| `panel-settings.png`         | A panel's Settings tab                                | getting-started                               |
| `panel-activity.png`         | A panel's Activity tab                                | getting-started                               |
| `add-panel-linux.png`        | Add a panel, a Linux setup code made                  | getting-started, installer-linux/README       |
| `add-panel-android-form.png` | Add a panel, the Android form before an app is there  | agent-android/README                          |
| `updates.png`                | The Updates page with an update installed             | getting-started, updates                      |
| `settings.png`               | Settings: Homey and other apps, About this controller | getting-started, homey-app/README             |
| `welcome.png`                | The welcome page a new tablet shows                   | getting-started                               |
