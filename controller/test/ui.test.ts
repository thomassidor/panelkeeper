import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UI_FILES } from '../src/ui/routes.ts';
import { startEnv, type TestEnv } from './helpers.ts';

const STATIC = new URL('../src/ui/static/', import.meta.url);
const BRAND = new URL('../../assets/brand/', import.meta.url);

let env: TestEnv;
beforeAll(async () => {
  env = await startEnv();
});
afterAll(() => env.close());

describe('admin UI files (docs/design.md)', () => {
  it('serves the fonts and the mark with their types', async () => {
    const types: Record<string, string> = {
      'fonts/instrument-sans-400.woff2': 'font/woff2',
      'fonts/jetbrains-mono-400.woff2': 'font/woff2',
      'mark.svg': 'image/svg+xml',
      'mark-night.svg': 'image/svg+xml',
      'app.css': 'text/css; charset=utf-8',
    };
    for (const [path, type] of Object.entries(types)) {
      const res = await fetch(`${env.url}/ui/${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toBe(type);
    }
  });

  it('serves nothing else', async () => {
    for (const path of ['nope.css', 'fonts/app.js', 'fonts/OFL-instrument-sans.txt', 'routes.ts'])
      expect((await fetch(`${env.url}/ui/${path}`)).status, path).toBe(404);
  });

  it('ships an OFL licence beside each font', () => {
    for (const path of UI_FILES.filter((p) => p.startsWith('fonts/'))) {
      const family = path.slice('fonts/'.length).replace(/-\d+\.woff2$/, '');
      expect(existsSync(new URL(`fonts/OFL-${family}.txt`, STATIC)), path).toBe(true);
    }
  });

  it('keeps the served marks the same as the sources in assets/brand', () => {
    for (const name of ['mark.svg', 'mark-night.svg'])
      expect(readFileSync(new URL(name, STATIC), 'utf8'), name).toBe(
        readFileSync(new URL(name, BRAND), 'utf8'),
      );
  });

  it('puts the mark in the login page, on the brand colour, with a favicon', async () => {
    const html = await (await fetch(`${env.url}/login`)).text();
    expect(html).toContain('<link rel="icon" href="/ui/mark.svg"');
    expect(html).toContain('<body class="plain brand">');
    expect(html).toContain('<img src="/ui/mark.svg" alt="">Panelkeeper');
  });

  // A plain 1fr track and a fieldset both grow to their widest content (a long select option, a
  // token), which pushed whole pages past a phone's screen.
  it('keeps the layout able to shrink to a phone screen', () => {
    const css = readFileSync(new URL('app.css', STATIC), 'utf8');
    const tracks = [...css.matchAll(/grid-template-columns:([^;]+);/g)].map((m) => m[1]!.trim());
    // A bare 1fr is minmax(auto, 1fr); inside minmax() the minimum is spelled out.
    for (const track of tracks)
      expect(track.replace(/minmax\([^)]*\)/g, ''), track).not.toMatch(/\b1fr\b/);
    const fieldsets = [...css.matchAll(/(^|\n)([^{}\n]*fieldset[^{}]*)\{([^}]*)\}/g)].filter((m) =>
      /display:/.test(m[3]!),
    );
    expect(fieldsets.length).toBeGreaterThan(0);
    for (const m of fieldsets) expect(m[3], m[2]).toContain('min-inline-size: 0');
  });

  // app.js runs only in a browser, so the test takes the one pure function out of it.
  it('keeps the More menu on the screen wherever its button is', () => {
    const js = readFileSync(new URL('app.js', STATIC), 'utf8');
    const src = /^function menuShift\([^)]*\) \{\n[\s\S]*?\n\}$/m.exec(js)?.[0];
    expect(src).toBeDefined();
    const menuShift = runInNewContext(`(${src})`) as (
      left: number,
      right: number,
      viewport: number,
      margin: number,
    ) => number;
    // A 288 px menu under a button whose right edge is at 210 px, on a 390 px phone.
    expect(menuShift(-78, 210, 390, 16)).toBe(94);
    // Too far right on a narrow window: it moves left.
    expect(menuShift(200, 500, 390, 16)).toBe(-126);
    // Room on both sides: it stays where it is.
    expect(menuShift(600, 888, 1280, 16)).toBe(0);
  });

  // Adding a panel is the Panels page's own action, not a page of the navigation (docs/03 §5).
  it('lists three pages in the navigation and still serves Add a panel', async () => {
    const { headers } = await env.admin();
    const html = await (await fetch(`${env.url}/`, { headers })).text();
    const nav = /<nav>(.*?)<\/nav>/.exec(html)?.[1] ?? '';
    expect([...nav.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[1], m[2]])).toEqual([
      ['/', 'Panels'],
      ['/updates', 'Updates'],
      ['/settings', 'Settings'],
    ]);
    for (const path of ['/enroll', '/devices/x', '/updates', '/settings'])
      expect((await fetch(`${env.url}${path}`, { headers, redirect: 'manual' })).status, path).toBe(
        200,
      );
  });

  it('shows the welcome page in the panels’ night colours', async () => {
    const html = await (await fetch(`${env.url}/welcome`)).text();
    expect(html).toContain('<body class="plain night">');
    expect(html).toContain('Panel ready');
  });
});
