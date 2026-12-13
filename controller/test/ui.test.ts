import { existsSync, readFileSync } from 'node:fs';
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

  it('shows the welcome page in the panels’ night colours', async () => {
    const html = await (await fetch(`${env.url}/welcome`)).text();
    expect(html).toContain('<body class="plain night">');
    expect(html).toContain('Panel ready');
  });
});
