import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildSite, renderIndex, repoRoot, siteFiles } from '../build.ts';

const html = await renderIndex();
const css = await readFile(join(repoRoot, 'website/site.css'), 'utf8');
const repo = 'https://github.com/thomassidor/panelkeeper';

const attrs = (name: string) =>
  [...html.matchAll(new RegExp(`\\s${name}="([^"]*)"`, 'g'))].map((m) => m[1]!);
const isExternal = (url: string) => /^[a-z]+:/i.test(url);

describe('the website', () => {
  it('serves files that are in the repo', () => {
    for (const source of Object.values(siteFiles))
      expect(existsSync(join(repoRoot, source)), source).toBe(true);
  });

  it('loads every picture, script, style and font from itself', () => {
    const local = [
      ...attrs('src'),
      ...attrs('srcset').flatMap((s) => s.split(',').map((part) => part.trim().split(/\s+/)[0]!)),
      ...attrs('href').filter((h) => !isExternal(h) && !h.startsWith('#')),
      ...[...css.matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]!),
    ];
    expect(local.length).toBeGreaterThan(10);
    for (const url of local) {
      expect(isExternal(url), `${url} is loaded from outside the site`).toBe(false);
      expect(siteFiles[url], `${url} is not served`).toBeDefined();
    }
  });

  it('links only to sections that are on the page', () => {
    const ids = new Set(attrs('id'));
    for (const href of attrs('href').filter((h) => h.startsWith('#')))
      expect(ids.has(href.slice(1)), href).toBe(true);
  });

  it('links to files on GitHub that exist', () => {
    const paths = attrs('href')
      .filter((h) => h.startsWith(`${repo}/blob/main/`) || h.startsWith(`${repo}/tree/main/`))
      .map((h) => h.replace(/^.*\/(blob|tree)\/main\//, '').replace(/#.*$/, ''));
    expect(paths.length).toBeGreaterThan(5);
    for (const path of paths) expect(existsSync(join(repoRoot, path)), path).toBe(true);
  });

  it('has no inline script or style, which the CSP would block', () => {
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g))
      expect(m[2]!.trim() === '' || /type="application\/ld\+json"/.test(m[1]!), m[0]).toBe(true);
    expect(html).not.toMatch(/<style\b|\sstyle="|\son[a-z]+="/i);
  });

  it('describes every picture that is not beside its own words', () => {
    for (const m of html.matchAll(/<img\b[^>]*>/g)) {
      const alt = /\salt="([^"]*)"/.exec(m[0])?.[1];
      expect(alt, m[0]).toBeDefined();
      // A mark sits beside its name (Panelkeeper's, or a related project's), so it says nothing more.
      if (!/brand\/mark|related\/\w+\.svg/.test(m[0]))
        expect(alt!.length, m[0]).toBeGreaterThan(10);
    }
  });

  it('names the version of this checkout, as the README and the Compose files do', async () => {
    const read = (path: string) => readFile(join(repoRoot, path), 'utf8');
    const source = await read('controller/src/version.ts');
    const minor = /CONTROLLER_VERSION = '(\d+\.\d+)\./.exec(source)?.[1];
    expect(minor).toBeDefined();
    expect(html).toContain(`Version ${minor} ·`);
    expect(html).toContain(`<span class="badge">${minor}</span>`);
    expect(await read('README.md')).toContain(`**Status: ${minor}.**`);
    for (const file of ['deploy/docker-compose.yml', 'deploy/https/docker-compose.yml'])
      for (const [, tag] of (await read(file)).matchAll(/image: ghcr\.io\/\S+:(\S+)/g))
        expect(tag, file).toBe(minor);
  });

  it('says panel, not device, to people (docs/design.md §7)', () => {
    const text = html.replace(/<[^>]+>/g, ' ');
    expect(text).not.toMatch(/\bdevices? (token|enrol)|enrollment token|\brevoke\b/i);
    expect(text).not.toMatch(/!\s/);
  });
});

describe('the built website', () => {
  let out = '';
  afterAll(() => rm(out, { recursive: true, force: true }));

  it('holds every served file, with its address for link previews and search engines', async () => {
    out = await mkdtemp(join(tmpdir(), 'pk-site-'));
    const base = 'https://example.com/panelkeeper/';
    const head = '<script defer src="/stats.js" data-price="$&"></script>';
    await buildSite(
      out,
      'https://example.com/panelkeeper',
      { name: 'A. Maker', url: 'https://maker.example.com/' },
      head,
    );
    for (const served of Object.keys(siteFiles))
      expect(existsSync(join(out, served)), served).toBe(true);
    const built = await readFile(join(out, 'index.html'), 'utf8');
    expect(built).toContain(`content="${base}images/social-preview.jpg"`);
    expect(built).toContain(`<meta property="og:url" content="${base}" />`);
    expect(built).toContain(`<link rel="canonical" href="${base}" />`);
    expect(built).toContain('Made by <a href="https://maker.example.com/">A. Maker</a>.');
    expect(built).toContain('<nav class="ts-bar" aria-label="maker.example.com">');
    expect(built).toContain('More projects on <strong>maker.example.com</strong>');
    expect(built.slice(0, built.indexOf('</head>'))).toContain(head);

    const ld = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(built);
    const data = JSON.parse(ld![1]!) as Record<string, unknown>;
    expect(data).toMatchObject({
      '@type': 'SoftwareApplication',
      name: 'Panelkeeper',
      operatingSystem: 'Linux, Android',
      url: base,
      sameAs: [repo],
      offers: { price: '0' },
      author: { '@type': 'Person', name: 'A. Maker', url: 'https://maker.example.com/' },
    });
    expect(data.description).toMatch(/wall|tablet|kiosk/i);

    expect(await readFile(join(out, 'robots.txt'), 'utf8')).toContain(
      `Sitemap: ${base}sitemap.xml`,
    );
    expect(await readFile(join(out, 'sitemap.xml'), 'utf8')).toContain(`<loc>${base}</loc>`);
  });

  it('names no address and no author without a deployment', async () => {
    const plain = await renderIndex();
    expect(plain).not.toMatch(/rel="canonical"|og:url|ld\+json|Made by|More projects on|ts-bar/);
  });
});
