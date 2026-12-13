# The website

Panelkeeper's one-page website: what it is, the admin page, the Homey app, how it fits together,
the tablets it runs on, the demo and the guides. Every guide link goes to the docs on GitHub, so
the site has nothing of its own to keep up to date but this page.

```sh
pnpm site                                   # http://127.0.0.1:8480, read fresh on every reload
node website/build.ts                       # the published folder, in website/_site
```

- `index.html`, `site.css` and `site.js` are the site. No generator: what is here is what is
  published.
- The pictures, the mark and the fonts stay where the repo keeps them (`docs/images/`,
  `assets/brand/`, the admin page's `fonts/`, the Homey store picture, the simulator's dashboards).
  [build.ts](build.ts) lists where each is served; add a file there when the page uses a new one.
- The look and words follow [docs/design.md](../docs/design.md), Decision 9. It loads nothing from
  other sites.
- `test/site.test.ts` checks that every picture, font and section link resolves, and that every
  link into the repo points at a file that exists. A renamed guide fails the test.
- `pnpm deploy:website` builds it for its real address and runs your own deploy command on the
  folder. Both are yours, so they go in `deploy/local.env` (gitignored) or the environment:

  ```sh
  PK_WEBSITE_URL=https://panelkeeper.example.com/
  PK_WEBSITE_DEPLOY=rsync -a --delete {dir}/ www@example.com:/srv/panelkeeper/
  ```

  `{dir}` becomes the built folder; `--dry-run` builds it and prints the command. Any host that
  serves static files will do.
