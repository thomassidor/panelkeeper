# Design — Panelkeeper's look

One identity for the admin UI, the Homey app and the screens the tablets show themselves. The idea: a wall tablet seen straight on, its screen lit. Teal is the frame; mint is only for what is lit.

[identity.html](identity.html) is the visual target: the mark, colours, type, components and mock-ups of every screen. Open it in a browser (Decision 6).

## 1. The mark

A tablet: the bezel, a lit pane, one glint, and the camera dot on top, the "keeper" that watches for people. It is drawn on a 48-unit grid: the bezel is 5 units wide and the pane 32 × 22.

| Mark | File (`assets/brand/`) | Use |
|---|---|---|
| <img src="../assets/brand/mark.svg" width="48" alt=""> | `mark.svg` | On white and light grounds; the admin favicon, login and welcome pages |
| <img src="../assets/brand/mark-night.svg" width="48" alt=""> | `mark-night.svg` | On the teal header (dark bezel) |
| <img src="../assets/brand/mark-offline.svg" width="48" alt=""> | `mark-offline.svg` | An offline panel, empty states: the pane is unlit |
| <img src="../assets/brand/mark-mono.svg" width="48" alt=""> | `mark-mono.svg` | One colour, for platforms that tint icons (the Homey app icon). The pane and camera dot are cut out; there is no glint, because in one colour it reads as a "no entry" stripe |
| <img src="../assets/brand/panel-icon-mono.svg" width="48" alt=""> | `panel-icon-mono.svg` | The Homey `panel` driver icon: a line drawing of the tablet with a dashboard on it, seen from its right. Athom wants driver icons to differ from the app icon and prefers an angled view. Drawn by `homey-app/artwork/driver-icon.py` |

- **Lit means online.** The pane is mint only where a real panel is answering.
- **Clear space:** the bezel's width (5 units) on every side. The wordmark is "Panelkeeper" in Instrument Sans 600, sentence case, with the mark on its left at about 1.6 × the cap height.
- The admin UI serves copies of `mark.svg` and `mark-night.svg` from `controller/src/ui/static/`; a test keeps them the same as the sources.

## 2. Colour

The admin UI's variables in `controller/src/ui/static/app.css`; dark is used when the browser prefers it.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--brand` | `#1F4E5F` | `#133540` | Header band, login ground, Homey `brandColor` (`#1F4E5F`) |
| `--glow` | `#7FE7CF` | `#7FE7CF` | The lit pane: active nav, focus on the live screen, buttons on panel screens |
| `--night` | `#0B181D` | `#0B181D` | Panel screens, toasts, the live-screen frame |
| `--bg` | `#F3F5F4` | `#0B181D` | Page ground |
| `--card` | `#FFFFFF` | `#12242A` | Cards |
| `--text` | `#0F2229` | `#E6EFEE` | Text |
| `--muted` | `#54666C` | `#93A8AC` | Labels, hints, secondary readings |
| `--line` | `#D8E0DF` | `#24393F` | Borders and rules |
| `--accent` | `#1F4E5F` | `#7FE7CF` | Links, primary buttons, focus |
| `--ok` | `#13855D` | `#5ED6A6` | Online |
| `--warn` | `#9A5600` | `#F0B046` | Battery under 25 % |
| `--danger` | `#BF2F2B` | `#FF8278` | Errors, reboot, revoke |
| `--offline` | `#7D8D92` | `#6C8287` | The hollow offline ring |

Text colours meet 4.5:1 on cards in both themes (the closest is `--ok` on white, 4.6:1), and `--offline` meets 3:1 for the ring. Status never relies on hue alone: online is a filled dot with a halo, offline a hollow ring, an error a word beside it.

## 3. Type

- **Instrument Sans** (400, 500, 600) for everything people read.
- **JetBrains Mono** (400) for what people type or copy exactly: URLs, IPs, versions, tokens, ids, JSON, logs.
- Both are SIL OFL 1.1, bundled as latin WOFF2 in `controller/src/ui/static/fonts/` with their licences (`OFL-*.txt`), about 72 KB together (Decision 4).
- Admin sizes: page title 26/30 · 600, section 18 · 600, body 15/22, labels 13 · 500, small 13.
- The panel screens and the Android app use the system font: one fewer thing to ship to each tablet.

## 4. Admin UI parts

<img src="images/panel-overview.png" width="640" alt="A panel's Overview tab: header with the verdict, tabs, the live screen in its dark frame, Screen and Health cards">

- Controls are at least 44 px tall (34 px for `button.small`). One primary button per card. Danger is outlined, never filled.
- Panel cards: the screenshot, the status dot with the name and a platform chip, a battery meter and brightness, the URL in mono, then model and agent version. An offline panel's screenshot is greyed, with "Offline · seen …" over it.
- Toasts are night-coloured in both themes, with a glow dot (red for errors).
- The live screen sits in a dark frame, like the tablet.
- A panel's page: a header with the name, a verdict line ("All good" in `--ok`, "2 things need attention" in `--danger`, "Offline" muted) and two actions, Reload page and More. Below it, tabs (Overview · Settings · Activity) underlined in the accent, then a banner for each thing that needs attention: a round mark in amber (warn) or red (error), what happened, and buttons for what to do. The Overview has the live picture and Recently on the left, Screen and Health on the right; Health gives a verdict per part in words, with the number under it. Settings is one list of sections, a row per setting with the control on the right, and links to the sections on the left where there is room.
- Rarely used things wait behind a disclosure ("More options", "Advanced").
- **On a phone** (600 px and narrower) the header takes two rows: the mark and Log out, then the three pages side by side, always in sight. Pages are one column, labels sit above their controls, tables scroll sideways inside their card, and toasts span the bottom of the screen. No page is wider than the screen, down to 320 px (Decision 5).
- Table columns show dates without seconds; the exact time is in the event log and the API.

## 5. The Homey app

<img src="../homey-app/assets/images/large.png" width="250" alt="The Homey store image: two wall tablets with dashboards on the brand teal">

Homey draws its own tiles, Flow editor and forms, and the app leaves them as they are. The brand shows through:

- `brandColor`, the app icon (`mark-mono.svg`) and the driver icon (`panel-icon-mono.svg`);
- the settings page's result line, with the admin page's status dot;
- the Panels widget: Homey's widget type and colours, with the admin page's status dot and battery, and screen pictures in the live screen's night frame. Its previews are the same parts as plain shapes, as Athom wants: a lit and an unlit screen, each with a dot and a bar under it;
- the images: the store images are wall tablets on the brand teal with the mint glow, like the social preview; the driver images are the tablet on white. Both show the demo's made-up dashboards, with no Homey name or logo (Athom doesn't allow them), and are drawn in `homey-app/artwork/images.html` (Decision 8).

## 6. On the panel

<img src="images/welcome.png" width="400" alt="The welcome page a new panel shows: the mark and &quot;Panel ready&quot; on the night ground">

What the tablet shows when it has no dashboard: while it connects, when the page fails to load, the maintenance PIN, and the controller's welcome page. These hang in hallways and kitchens, often in the dark:

- Night `#0B181D` ground, text `#E6EFEE` and `#8FA3A7`, nothing bright but the mark's pane and one mint button.
- The panel's name large enough to read from across the room (about 9 % of the screen's shorter side).
- At most one action, at least 64 px tall.
- The mark's pane pulses while connecting (not with reduced motion), and is unlit when the page failed.

## 7. Words

- Say what happened, then what to do: "Can't load the dashboard. Trying again in 30 s." The technical cause goes in the event log.
- *Panel* in all text people see; *device* stays in the API, the protocol and the code. Likewise *setup code* (an enrollment token), *Add a panel* (enroll) and *Remove* (revoke a device).
- A label says what it sets, with its unit ("Retry a failed page after (seconds)"); a hint says what it does for you, or is left out. Durations people pick from a list (Never, 30 s, 1 min …) are a select, not a number of seconds.
- An error shows no code. The admin page puts the API's in words (`errorText` in `app.js`): its own sentence for the common ones, else the message with *panel* for *device*.
- Say whether a change is saved: settings save as they change ("Saved", or "Saved. The panel gets it when it's back online."); a quick action says it isn't saved.
- Sentence case; units the way people say them ("Brightness · 70%"); no exclamation marks.
- A confirm names the panel and what happens next: "Reboot Kitchen? It will be back in about a minute."

### Decisions

1. **Mint is the glow.** Status green (`--ok`) is a darker, different green so the two aren't confused.
2. **"Panel" in text people see, "device" in the API.** People call a wall tablet a panel; the API, protocol and code keep `device`, so nothing on the wire changes.
3. **Panel screens are always in night colours**, whatever the time. Following the brightness schedule would mean two looks to test for a screen people rarely see.
4. **Fonts are bundled, not loaded from Google**, because the controller is often on a network without internet access, and the admin page shouldn't call out. The map a panel's location is chosen on is bundled for the same reason, and so that no map service learns where the panel is: outlines and cities from Natural Earth (public domain), made by `controller/scripts/make-map.ts`. It shows no streets, and needn't: the sun's times need only about 10 km.
5. **The admin page works on a phone**, because a panel is often looked after from the hallway it hangs in. The layout shrinks with the screen rather than having a separate mobile view, so there is one page to test. A test (`controller/test/ui.test.ts`) rejects the two CSS habits that make a page wider than a phone: a bare `1fr` grid track and a `fieldset` without `min-inline-size: 0`.
6. **`identity.html` is the target, not a record.** Where the build differs from it (wording, the panel screens, the PIN keypad, the admin screens), the build changes to match, except as Decision 7 says. Its open questions are answered by Decisions 1–3. It is left out of Prettier so it stays byte for byte the page as published.
7. **What acts now and what is saved are kept apart.** A setting changed from two places, or a button that quietly saves, leaves people unsure what the panel will do after a restart. So saved settings live in one place (a panel's Settings tab) and quick actions say that they aren't saved (`03-controller.md` Decision 31). For the admin UI's structure and words (the three-page navigation, *Add a panel*, a panel's tabs), this decision and `03-controller.md` §5 win over `identity.html`'s admin mock-ups, which stay the target for the look.
8. **The Homey store images are drawn, not photographed.** Athom rejects an app image that is one flat shape on a plain ground, and there is no lifestyle photo. So the store images are tablets showing real-looking dashboards on the teal, drawn in HTML and rendered by `homey-app/artwork/render.sh`, so they can be redrawn when the look changes. A photo can still replace them.
9. **The website is one hand-written page in the admin page's look.** It lives in `website/`, uses the colours, fonts and marks above and the screenshots in `docs/images/`, and loads nothing from other sites (like Decision 4). Its hero draws wall tablets in CSS showing the demo's dashboards, in the night bezel with the mark's glint; the "Try it" band is night, like the panel screens. No site generator: the guides stay on GitHub and the site links to them, so there is one copy of each, and a test fails when a link into the repo breaks. `pnpm deploy:website` publishes it, with the address and deploy command in `deploy/local.env`, so the repository names no host ([website/README.md](../website/README.md)).
