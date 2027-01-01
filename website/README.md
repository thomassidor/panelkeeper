# The website

Panelkeeper's one-page website: what it is, how the brightness follows the day, the admin page, the
Homey app, how it fits together, the tablets it runs on, the demo, the way to a first tablet, and
common questions. Every guide link goes to the docs on GitHub, so
the site has nothing of its own to keep up to date but this page.

```sh
pnpm site                                   # http://127.0.0.1:8480, read fresh on every reload
node website/build.ts                       # the published folder, in website/_site
```

- `index.html`, `site.css` and `site.js` are the site. No generator: what is here is what is
  published.
- The pictures, the mark and the fonts stay where the repo keeps them (`docs/images/`,
  `assets/brand/`, the admin page's `fonts/`, the simulator's dashboards).
  [build.ts](build.ts) lists where each is served; add a file there when the page uses a new one.
- *Works well with* links the maker's other Homey apps, Widgetkeeper and Lightkeeper. Each card is
  in that project's colours, with its mark and a picture copied from its repo into `docs/related/`
  (the README's *Related projects* uses the same marks). Their words are the same on every
  project's site, so change them there too.
- The look and words follow [docs/design.md](../docs/design.md), Decision 9. It loads nothing from
  other sites.
- `test/site.test.ts` checks that every picture, font and section link resolves, that every
  link into the repo points at a file that exists, that the page has no inline script or style
  (the host's CSP allows only the site's own files), that every picture but the mark has alt text,
  and that the page names this checkout's version. A renamed guide fails the test.
- `pnpm deploy:website` builds it for its real address and runs your own deploy command on the
  folder. Both are yours, so they go in `deploy/local.env` (gitignored; `PK_LOCAL_ENV` names another
  file) or the environment:

  ```sh
  PK_WEBSITE_URL=https://panelkeeper.example.com/
  PK_WEBSITE_DEPLOY=rsync -a --delete {dir}/ www@example.com:/srv/panelkeeper/
  ```

  `{dir}` becomes the built folder; `--dry-run` builds it and prints the command. Any host that
  serves static files will do.

  The address goes into the page where it has to be absolute: the canonical link, the link
  preview (`og:url`, `og:image`), the structured data for search engines (a
  `<script type="application/ld+json">`, which is data, not a script, so the CSP allows it), and
  the `robots.txt` and `sitemap.xml` the build adds. Three more settings are optional. Two name who
  made the site, in a bar at the top that links to their own site, in the footer and in the
  structured data. The third is HTML for the end of the page's head, such as the script of your host's
  visitor statistics; quote it, and mind that the host's CSP must allow it:

  ```sh
  PK_WEBSITE_AUTHOR_NAME=Your Name
  PK_WEBSITE_AUTHOR_URL=https://you.example.com/
  PK_WEBSITE_HEAD='<script defer src="/stats.js"></script>'
  ```
