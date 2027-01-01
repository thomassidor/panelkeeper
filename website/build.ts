// Builds the website into one folder, or serves it while you edit it.
//
//   node website/build.ts                    # website/_site
//   node website/build.ts --out <dir> --base-url https://example.com/panelkeeper/
//   node website/build.ts --serve [port]     # http://127.0.0.1:8480, read fresh on every request
//
// The page's images, marks and fonts stay where the rest of the repo keeps them (docs/images,
// assets/brand, the admin page's fonts); this file says where each is served. Nothing is
// generated, so the page in website/ is the page that is published.

import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const fonts = 'controller/src/ui/static/fonts';

/** Served path → file in the repo. */
export const siteFiles: Record<string, string> = {
  'index.html': 'website/index.html',
  'site.css': 'website/site.css',
  'site.js': 'website/site.js',
  'brand/mark.svg': 'assets/brand/mark.svg',
  'brand/mark-night.svg': 'assets/brand/mark-night.svg',
  'fonts/instrument-sans-400.woff2': `${fonts}/instrument-sans-400.woff2`,
  'fonts/instrument-sans-500.woff2': `${fonts}/instrument-sans-500.woff2`,
  'fonts/instrument-sans-600.woff2': `${fonts}/instrument-sans-600.woff2`,
  'fonts/jetbrains-mono-400.woff2': `${fonts}/jetbrains-mono-400.woff2`,
  'fonts/OFL-instrument-sans.txt': `${fonts}/OFL-instrument-sans.txt`,
  'fonts/OFL-jetbrains-mono.txt': `${fonts}/OFL-jetbrains-mono.txt`,
  'images/panels.png': 'docs/images/panels.png',
  'images/panels-dark.png': 'docs/images/panels-dark.png',
  'images/panel-overview.png': 'docs/images/panel-overview.png',
  'images/phone-overview.png': 'docs/images/phone-overview.png',
  'images/architecture.svg': 'docs/images/architecture.svg',
  'images/architecture-dark.svg': 'docs/images/architecture-dark.svg',
  'images/social-preview.jpg': 'docs/images/social-preview.jpg',
  'images/homey-widget.png': 'docs/images/homey-widget.png',
  'images/homey-widget-list.png': 'docs/images/homey-widget-list.png',
  'images/dimming-day.jpg': 'docs/images/dimming-day.jpg',
  'images/dimming-evening.jpg': 'docs/images/dimming-evening.jpg',
  'images/dimming-late.jpg': 'docs/images/dimming-late.jpg',
  'images/dimming-night.jpg': 'docs/images/dimming-night.jpg',
  'images/dimming-map.png': 'docs/images/dimming-map.png',
  'images/dimming-room.png': 'docs/images/dimming-room.png',
  'images/dimming-overview.png': 'docs/images/dimming-overview.png',
  'images/screens/kitchen.jpg': 'tools/simulator/screens/kitchen.jpg',
  'images/screens/hallway.jpg': 'tools/simulator/screens/hallway.jpg',
  // Pictures for posts elsewhere, linked by address: docs/promo/README.md.
  'promo/1-header.jpg': 'docs/promo/1-header.jpg',
  'promo/2-homey.jpg': 'docs/promo/2-homey.jpg',
  'promo/3-panelkeeper.jpg': 'docs/promo/3-panelkeeper.jpg',
  // Works well with: the other projects' marks and pictures, copied from their repos.
  'images/related/widgetkeeper.svg': 'docs/related/widgetkeeper.svg',
  'images/related/widgetkeeper.jpg': 'docs/related/widgetkeeper.jpg',
  'images/related/lightkeeper.svg': 'docs/related/lightkeeper.svg',
  'images/related/lightkeeper.jpg': 'docs/related/lightkeeper.jpg',
};

/** Who made the site, for the top bar, the footer and the structured data. Set by the deployment. */
export interface Author {
  name: string;
  url: string;
}

const repo = 'https://github.com/thomassidor/panelkeeper';

const withSlash = (url: string) => (url.endsWith('/') ? url : `${url}/`);

const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

/** Structured data for search engines. Not run as a script, so the CSP allows it. */
function structuredData(html: string, base: string, author?: Author): string {
  const description = /<meta\s+name="description"\s+content="([^"]*)"/.exec(html)?.[1] ?? '';
  const data = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Panelkeeper',
    description,
    applicationCategory: 'UtilitiesApplication',
    operatingSystem: 'Linux, Android',
    license: 'https://www.apache.org/licenses/LICENSE-2.0',
    url: base,
    sameAs: [repo],
    image: `${base}images/social-preview.jpg`,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    ...(author && { author: { '@type': 'Person', name: author.name, url: author.url } }),
  };
  // `<` escaped, so no text in it can close the script element.
  const json = JSON.stringify(data, null, 2).replaceAll('<', '\\u003c');
  return `<script type="application/ld+json">\n${json}\n</script>`;
}

/** The bar above the header, back to the maker's own site. */
function makerBar(author: Author): string {
  const host = escapeHtml(new URL(author.url).host);
  return `<nav class="ts-bar" aria-label="${host}">
      <div class="wrap">
        <a href="${escapeHtml(author.url)}"
          ><span aria-hidden="true">←</span
          ><em>More projects on <strong>${host}</strong></em></a
        >
      </div>
    </nav>`;
}

/**
 * The page as published. Its address, its author and what its host adds to the head are the
 * deployment's, not the repo's, so with a base URL the page gets its canonical address, absolute
 * link-preview addresses and structured data, with an author a bar and a footer line naming them,
 * and with `head` that HTML at the end of its head.
 */
export async function renderIndex(
  baseUrl?: string,
  author?: Author,
  head?: string,
): Promise<string> {
  let html = await readFile(join(repoRoot, siteFiles['index.html']!), 'utf8');
  if (head) html = html.replace('  </head>', () => `    ${head}\n  </head>`);
  if (baseUrl) {
    const base = withSlash(baseUrl);
    html = html
      .replace('content="images/social-preview.jpg"', `content="${base}images/social-preview.jpg"`)
      .replace(
        '<meta property="og:type"',
        `<link rel="canonical" href="${base}" />\n    <meta property="og:url" content="${base}" />\n    <meta property="og:type"`,
      )
      .replace('</head>', `${structuredData(html, base, author)}\n  </head>`);
  }
  if (author)
    html = html
      .replace('<header class="top">', () => `${makerBar(author)}\n\n    <header class="top">`)
      .replace(
        '<p class="fine">',
        () =>
          `<p class="fine">Made by <a href="${escapeHtml(author.url)}">${escapeHtml(author.name)}</a>. `,
      );
  return html;
}

/** robots.txt and sitemap.xml, which need the site's absolute address. */
function crawlerFiles(baseUrl: string): Record<string, string> {
  const base = withSlash(baseUrl);
  return {
    'robots.txt': `User-agent: *\nAllow: /\n\nSitemap: ${base}sitemap.xml\n`,
    'sitemap.xml':
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      `  <url><loc>${escapeHtml(base)}</loc></url>\n` +
      '</urlset>\n',
  };
}

export async function buildSite(
  outDir: string,
  baseUrl?: string,
  author?: Author,
  head?: string,
): Promise<void> {
  await rm(outDir, { recursive: true, force: true });
  for (const [served, source] of Object.entries(siteFiles)) {
    const target = join(outDir, served);
    await mkdir(dirname(target), { recursive: true });
    if (served === 'index.html') await writeFile(target, await renderIndex(baseUrl, author, head));
    else await copyFile(join(repoRoot, source), target);
  }
  if (baseUrl)
    for (const [served, body] of Object.entries(crawlerFiles(baseUrl)))
      await writeFile(join(outDir, served), body);
}

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function serve(port: number): void {
  createServer((req, res) => {
    const path =
      decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname).slice(1) || 'index.html';
    const source = siteFiles[path];
    if (!source) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    const body = path === 'index.html' ? renderIndex() : readFile(join(repoRoot, source));
    body.then(
      (data) =>
        res
          .writeHead(200, {
            'content-type': types[extname(path)] ?? 'application/octet-stream',
            'cache-control': 'no-store',
          })
          .end(data),
      (err: unknown) => res.writeHead(500, { 'content-type': 'text/plain' }).end(String(err)),
    );
  }).listen(port, '127.0.0.1', () => console.log(`The website is at http://127.0.0.1:${port}`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes('--serve')) {
    const port = Number(value('--serve'));
    serve(Number.isInteger(port) && port > 0 ? port : 8480);
  } else {
    const out = resolve(value('--out') ?? join(repoRoot, 'website/_site'));
    await buildSite(out, value('--base-url'));
    console.log(`Built the website in ${out}`);
  }
}
