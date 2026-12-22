import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { localMinutes } from '@panelkeeper/protocol';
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
      'map.js': 'text/javascript; charset=utf-8',
      'map.json': 'application/json; charset=utf-8',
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

  it('knows the cities the map needs to start in the right place', async () => {
    type City = [name: string, longitude: number, latitude: number, rank: number, ...string[]];
    const { cities } = JSON.parse(readFileSync(new URL('map.json', STATIC), 'utf8')) as {
      cities: City[];
    };
    const map = (await import(new URL('map.js', STATIC).href)) as {
      zoneCity(cities: City[], timeZone?: string): City | undefined;
      nearestCity(cities: City[], place: { latitude: number; longitude: number }): City | undefined;
    };
    expect(map.zoneCity(cities, 'Europe/Berlin')?.slice(1, 3)).toEqual([13.4, 52.52]);
    expect(map.zoneCity(cities, 'America/New_York')?.[2]).toBeCloseTo(40.7, 0);
    for (const zone of ['Europe/Zurich', 'Europe/Kiev', 'Europe/Kyiv'])
      expect(map.zoneCity(cities, zone), zone).toBeDefined();
    expect(map.zoneCity(cities, 'Europe/Vienna')?.[0]).toBe('Vienna');
    expect(map.zoneCity(cities, 'UTC')).toBeUndefined();
    expect(map.nearestCity(cities, { latitude: 52.4, longitude: 13.1 })?.[0]).toBe('Berlin');
    expect(map.nearestCity(cities, { latitude: 52, longitude: 15.3 })?.[0]).not.toBe('Berlin');
    expect(map.nearestCity(cities, { latitude: -40, longitude: -120 })).toBeUndefined();
  });

  // The agents' examples (packages/protocol/test), so the page shows what the panels do.
  it('writes times in the clock that is set', () => {
    const js = readFileSync(new URL('app.js', STATIC), 'utf8');
    const part = js.slice(js.indexOf("let clock = 'auto'"), js.indexOf('// End of the clock.'));
    const times = (clock: string) =>
      (
        runInNewContext(
          `${part}; clock = '${clock}'; [fmtMinutes(0), fmtMinutes(1350), fmtHour(0), fmtHour(18)]`,
        ) as string[]
      ).map((t) => t.toLowerCase().replace(/\s/g, ' '));
    expect(times('24h')).toEqual(['00:00', '22:30', '00', '18']);
    expect(times('12h')).toEqual(['12:00 am', '10:30 pm', '12 am', '6 pm']);
  });

  // Browsers write those in the device's clock, not the one that is set.
  it("doesn't use the browser's own time fields", () => {
    expect(readFileSync(new URL('app.js', STATIC), 'utf8')).not.toContain("type: 'time'");
  });

  it('says in words what was done to a panel', () => {
    const js = readFileSync(new URL('app.js', STATIC), 'utf8');
    const part = js.slice(js.indexOf('const FIELD_NAMES'), js.indexOf('const actorLabel'));
    const words = (entry: object) =>
      runInNewContext(`${part}; describeAudit(${JSON.stringify(entry)})`) as string;
    expect(words({ action: 'deployment.cancel', params: { version: '1.2.3' } })).toBe(
      'Update 1.2.3 cancelled',
    );
    const params = { display: { light: { follow: true } }, kiosk: { zoom: 1.1 } };
    expect(words({ action: 'config.patch', params })).toBe(
      'Changed adjusting to the light in the room, zoom',
    );
  });

  it('draws only the page that was opened last, and stops what an earlier one starts', async () => {
    const js = readFileSync(new URL('app.js', STATIC), 'utf8');
    const router = js.slice(
      js.indexOf('/** The page in front: what to stop'),
      js.indexOf('function navigate('),
    );
    interface Page {
      main: { replaceChildren: (text: string) => void };
      onLeave: (stop: () => void) => void;
      setTitle: (text: string) => void;
    }
    const did: string[] = [];
    const location = { pathname: '/devices/dev1' };
    const document = { title: '', querySelectorAll: () => [] };
    let answer = () => {};
    const { route } = runInNewContext(`${router}; ({ route })`, {
      location,
      document,
      main: { replaceChildren: (text: string) => did.push(`drew ${text}`) },
      h: (_tag: string, _attrs: object, text: string) => text,
      devicePage: async (_id: string, { main, onLeave, setTitle }: Page) => {
        onLeave(() => did.push('left the panel'));
        await new Promise<void>((r) => (answer = r));
        setTitle('Kitchen');
        main.replaceChildren('the panel');
        onLeave(() => did.push('stopped its picture'));
        throw new Error('too late');
      },
      updatesPage: ({ main, setTitle }: Page) => {
        setTitle('Updates');
        main.replaceChildren('Updates');
      },
    }) as { route: () => Promise<void> };
    const slow = route();
    location.pathname = '/updates';
    await route();
    answer();
    await slow;
    expect(did).toEqual(['left the panel', 'drew Updates', 'stopped its picture']);
    expect(document.title).toBe('Updates · Panelkeeper');
  });

  it('works out the brightness as the agents do', () => {
    const js = readFileSync(new URL('app.js', STATIC), 'utf8');
    const start = js.indexOf('// The brightness schedule as the agents work it out');
    const end = js.indexOf('// End of the brightness schedule.');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const { day, next, shift, room } = runInNewContext(
      `${js.slice(start, end)}; ({ day: brightnessDay, next: nextFade, shift: roomShift, room: roomBrightness })`,
    ) as {
      day: (config: object, now: number, nowMs: number, fades: boolean) => Day;
      next: (day: Day, now: number) => object | null;
      shift: (config: object, lux: number) => number | null;
      room: (config: object, plan: number, now: number, shift: number | null) => number;
    };
    type Day = { at(m: number): number; trend(m: number): number };
    const file = new URL('../../packages/protocol/test/brightness-examples.json', import.meta.url);
    const examples = JSON.parse(readFileSync(file, 'utf8')) as {
      config: { timezone: string };
      plans: [string, number, number][];
      room?: [string, number, number][];
    }[];
    for (const { config, plans, room: lit = [] } of examples) {
      for (const [iso, value, trend] of plans) {
        const now = localMinutes(new Date(iso), config.timezone);
        const today = day(config, now, Date.parse(iso), true);
        expect([today.at(now), today.trend(now)], iso).toEqual([value, trend]);
      }
      for (const [iso, lux, value] of lit) {
        const now = localMinutes(new Date(iso), config.timezone);
        const plan = day(config, now, Date.parse(iso), true).at(now);
        expect(room(config, plan, now, shift(config, lux)), `${iso}, ${lux} lux`).toBe(value);
      }
    }

    const { config } = examples[0]!;
    const noon = Date.parse('2026-12-21T12:00:00+01:00');
    const today = day(config, 720, noon, true);
    expect(next(today, 720)).toMatchObject({ under: false, value: 30 });
    expect(next(today, 950)).toMatchObject({ under: true, value: 30 });
    expect(next(today, 1200)).toEqual({ under: false, from: 1380, to: 1395, value: 5 });
    // An agent from before the fade: at once, and without the sun.
    const old = day(config, 720, noon, false);
    expect([old.at(1200), old.at(1379), old.at(1380)]).toEqual([70, 70, 5]);
    expect(next(old, 720)).toEqual({ under: false, from: 1380, to: 1381, value: 5 });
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
