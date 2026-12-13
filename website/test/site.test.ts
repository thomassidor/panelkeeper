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
// The host's first-party analytics: served from the site's own address by the host, not from the repo.
const analytics = '/_ek/script.js';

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
    expect(local.filter((url) => url === analytics)).toHaveLength(1);
    for (const url of local.filter((u) => u !== analytics)) {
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

  it('says panel, not device, to people (docs/design.md §7)', () => {
    const text = html.replace(/<[^>]+>/g, ' ');
    expect(text).not.toMatch(/\bdevices? (token|enrol)|enrollment token|\brevoke\b/i);
    expect(text).not.toMatch(/!\s/);
  });
});

describe('the built website', () => {
  let out = '';
  afterAll(() => rm(out, { recursive: true, force: true }));

  it('holds every served file, with an absolute picture for link previews', async () => {
    out = await mkdtemp(join(tmpdir(), 'pk-site-'));
    await buildSite(out, 'https://example.com/panelkeeper');
    for (const served of Object.keys(siteFiles))
      expect(existsSync(join(out, served)), served).toBe(true);
    const built = await readFile(join(out, 'index.html'), 'utf8');
    expect(built).toContain('content="https://example.com/panelkeeper/images/social-preview.png"');
    expect(built).toContain('<meta property="og:url" content="https://example.com/panelkeeper/">');
  });
});
