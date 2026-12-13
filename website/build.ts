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
  'images/social-preview.png': 'docs/images/social-preview.png',
  'images/homey.png': 'homey-app/assets/images/xlarge.png',
  'images/screens/kitchen.jpg': 'tools/simulator/screens/kitchen.jpg',
  'images/screens/hallway.jpg': 'tools/simulator/screens/hallway.jpg',
};

/**
 * The page as published. Link previews want an absolute picture address, which only the
 * deployment knows, so with a base URL the social preview's address is made absolute.
 */
export async function renderIndex(baseUrl?: string): Promise<string> {
  let html = await readFile(join(repoRoot, siteFiles['index.html']!), 'utf8');
  if (baseUrl) {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    html = html
      .replace('content="images/social-preview.png"', `content="${base}images/social-preview.png"`)
      .replace(
        '<meta property="og:type"',
        `<meta property="og:url" content="${base}">\n<meta property="og:type"`,
      );
  }
  return html;
}

export async function buildSite(outDir: string, baseUrl?: string): Promise<void> {
  await rm(outDir, { recursive: true, force: true });
  for (const [served, source] of Object.entries(siteFiles)) {
    const target = join(outDir, served);
    await mkdir(dirname(target), { recursive: true });
    if (served === 'index.html') await writeFile(target, await renderIndex(baseUrl));
    else await copyFile(join(repoRoot, source), target);
  }
  // GitHub Pages would otherwise run the folder through Jekyll.
  await writeFile(join(outDir, '.nojekyll'), '');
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
