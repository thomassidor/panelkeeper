# Promo pictures

Pictures for posts about Panelkeeper, such as the Homey app's thread on the Homey forum. The
website serves the first three at `/promo/<name>.jpg`, so a post can link them by address; the
teaser is one to upload with a post.

| File                | Shows                                                                   |
| ------------------- | ----------------------------------------------------------------------- |
| `1-header.jpg`      | "Your wall tablets, as Homey devices": a tablet and the Panels widget   |
| `2-homey.jpg`       | "Flows that know your tablets": When / And / Then, and the widget       |
| `3-panelkeeper.jpg` | "Set up once, then simply look after": the three parts, the admin page |
| `4-teaser.jpg`      | "Manage your wall tablets from Homey": a tablet and the admin page, for a post about something else |

Each `.html` draws one at 1200 × 675 from the repo's fonts, mark and screenshots (`promo.css` is
what they share). `render.sh` saves them as JPEGs at 2400 × 1350. Render them again when a
screenshot they use changes.
