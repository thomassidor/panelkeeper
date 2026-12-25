import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { localMinutes } from '@panelkeeper/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { UI_FILES } from '../src/ui/routes.ts';
import { startEnv, type TestEnv } from './helpers.ts';

const STATIC = new URL('../src/ui/static/', import.meta.url);
const BRAND = new URL('../../assets/brand/', import.meta.url);
/** app.js runs only in a browser, so the tests take the parts they need out of its text. */
const js = readFileSync(new URL('app.js', STATIC), 'utf8');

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

  it('writes times in the clock that is set', () => {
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

  it('says how far a tablet that scanned the QR code is', () => {
    const part = js.slice(
      js.indexOf('function setupProgress'),
      js.indexOf('// End of setting up a tablet.'),
    );
    const clock = 'const fmtClock = (d) => d.toISOString().slice(11, 16);';
    const words = (token: object) =>
      runInNewContext(
        `${clock} ${part}; setupProgress(${JSON.stringify({ useCount: 0, maxUses: 1, usedAt: null, appDownload: null, ...token })}, 'https://pk.example.com')`,
      ) as string;
    const appDownload = (status: string) => ({ status, at: '2026-01-02T10:03:00.000Z' });
    expect(words({})).toMatch(/^No tablet has asked .* can’t reach https:\/\/pk\.example\.com/);
    expect(words({ appDownload: appDownload('running') })).toContain(
      'downloading the app, since 10:03',
    );
    expect(words({ appDownload: appDownload('done') })).toContain('downloaded the app at 10:03');
    expect(words({ appDownload: appDownload('broken') })).toContain('broke off at 10:03');
    // Each says how to go on without the QR code.
    for (const token of [{}, ...['done', 'broken'].map((s) => ({ appDownload: appDownload(s) }))])
      expect(words(token)).toContain('over USB');
    expect(words({})).toContain('Android 17');
    expect(words({ appDownload: appDownload('done'), useCount: 1 })).toBe('');
    // A code for several tablets: the download was of the one that is set up already.
    const usedAt = '2026-01-02T10:05:00.000Z';
    expect(words({ appDownload: appDownload('done'), usedAt, useCount: 1, maxUses: 3 })).toMatch(
      /^No tablet/,
    );
  });

  it('writes the USB commands so that a panel name can do nothing in a shell', () => {
    const part = js.slice(
      js.indexOf('function usbCommands'),
      js.indexOf('// End of setting up a tablet.'),
    );
    const last = (name: string) =>
      (
        runInNewContext(
          `${part}; usbCommands('https://pk.example.com', 'pk_enr_x', ${JSON.stringify(name)})`,
        ) as string
      )
        .split('\n')
        .at(-1);
    expect(last('Køkken 2')).toContain("--es enrollmentToken 'pk_enr_x' --es name 'Køkken 2'\"");
    expect(last(`a'; $(reboot) "\``)).toContain("--es name 'a reboot'\"");
    expect(last('$')).toContain("--es name 'tablet'\"");
  });

  // Browsers write those in the device's clock, not the one that is set.
  it("doesn't use the browser's own time fields", () => {
    expect(js).not.toContain("type: 'time'");
  });

  it('says in words what was done to a panel', () => {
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

  // The browser can't do this: it goes back before the page is drawn, when there is nothing to scroll.
  it('opens a page at its top, and goes back to where the one before was left', async () => {
    const router = js.slice(
      js.indexOf('/** The page in front: what to stop'),
      js.indexOf("document.addEventListener('click', (ev) => {\n  const a = ev.target"),
    );
    const popstate = js.slice(
      js.indexOf('// A change of the hash alone'),
      js.indexOf('// Pages write times, so the clock'),
    );
    const window = { scrollY: 0, height: 0 };
    const location = { pathname: '/' };
    const entries: { path: string; state: unknown }[] = [{ path: '/', state: null }];
    let at = 0;
    let onPop = (_ev: { state: unknown }) => {};
    const seen: string[] = [];
    const scrollTo = (_x: number, y: number) => (window.scrollY = Math.min(y, window.height));
    const draw = (page: string, height: number) => {
      window.height = height;
      scrollTo(0, window.scrollY);
      seen.push(`${page} drawn`);
    };
    let done = Promise.resolve();
    const { navigate } = runInNewContext(`${router}\n${popstate}\n({ navigate })`, {
      location,
      document: { title: '', querySelectorAll: () => [] },
      window: {
        addEventListener: (_type: string, listener: typeof onPop) => (onPop = listener),
        get scrollY() {
          return window.scrollY;
        },
        scrollTo,
      },
      history: {
        pushState: (state: unknown, _title: string, path: string) => {
          entries.splice(++at, Infinity, { path, state });
          location.pathname = path;
        },
        replaceState: (state: unknown) => (entries[at]!.state = state),
      },
      main: { replaceChildren: (page: string, height: number) => draw(page, height) },
      // The list is drawn empty and gets its cards later, a panel's page is drawn after an answer.
      devicesPage: ({ main }: { main: { replaceChildren: (...a: unknown[]) => void } }) =>
        (done = (async () => {
          main.replaceChildren('list', 0);
          await Promise.resolve();
          window.height = 2000;
        })()),
      devicePage: (
        _id: string,
        { main }: { main: { replaceChildren: (...a: unknown[]) => void } },
      ) =>
        (done = (async () => {
          await Promise.resolve();
          seen.push(`list at ${window.scrollY}`);
          main.replaceChildren('panel', 1000);
          seen.push(`panel at ${window.scrollY}`);
        })()),
    }) as { navigate: (path: string) => void };
    const settled = async () => {
      await done;
      await new Promise((r) => setImmediate(r));
    };
    const go = async (by: number) => {
      at += by;
      location.pathname = entries[at]!.path;
      onPop({ state: entries[at]!.state });
      await settled();
    };

    window.height = 2000;
    window.scrollY = 900;
    navigate('/devices/dev1');
    await settled();
    // The list stays where it is until the panel's page takes its place.
    expect(seen).toEqual(['list at 900', 'panel drawn', 'panel at 0']);
    scrollTo(0, 400);
    await go(-1);
    expect(window.scrollY).toBe(900);
    await go(1);
    expect(window.scrollY).toBe(0);
  });

  // Panels report every few seconds. A card that is drawn again loses the keyboard focus, and a click
  // on it, so it has to be the same element with other text.
  it('updates the cards of the panels in place', () => {
    const between = (from: string, to: string) => js.slice(js.indexOf(from), js.indexOf(to));
    /** As much of an element as the cards use. */
    class El {
      children: El[] = [];
      parent: El | null = null;
      text = '';
      hidden = false;
      className = '';
      src = '';
      title = '';
      dataset = {};
      style = {};
      readonly tag: string;
      constructor(tag: string) {
        this.tag = tag;
      }
      get textContent(): string {
        return this.text + this.children.map((c) => c.textContent).join('');
      }
      set textContent(text: string) {
        this.children = [];
        this.text = text;
      }
      get outerHTML(): string {
        return `<${this.tag} ${this.className}>${this.text}${this.children.map((c) => c.outerHTML).join('')}`;
      }
      append(child: El | string) {
        if (typeof child === 'string') this.text += child;
        else this.insertBefore(child, null);
      }
      remove() {
        moved.push(this);
        if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
        this.parent = null;
      }
      insertBefore(child: El, before: El | null) {
        if (child.parent) child.remove();
        const at = before ? this.children.indexOf(before) : this.children.length;
        this.children.splice(at, 0, child);
        child.parent = this;
      }
      replaceWith(other: El) {
        this.parent!.insertBefore(other, this);
        this.remove();
      }
      setAttribute() {}
    }
    const moved: El[] = [];
    interface Card {
      el: El;
      update: (d: object) => void;
    }
    const { deviceCard, arrange } = runInNewContext(
      `${between('/** Creates an element.', '/** How far to move a menu')}
       ${between('const ago =', '/** A file size in MB')}
       ${between('const pct =', '/** A table with headings')}
       ${between('/** A battery meter', '// ------')}
       ${between("/** A panel's card on the Panels page.", 'async function devicesPage(')}
       ({ deviceCard, arrange })`,
      { document: { createElement: (tag: string) => new El(tag) } },
    ) as { deviceCard: (id: string) => Card; arrange: (parent: El, nodes: El[]) => void };

    const kitchen = {
      name: 'Kitchen',
      platform: 'linux',
      online: true,
      state: { battery: { level: 80 }, screen: { brightness: 70, on: true } },
    };
    const card = deviceCard('dev1');
    card.update(kitchen);
    expect(card.el.textContent).toContain('80%');
    expect(card.el.textContent).toContain('☀ 70%');
    const parts = [...card.el.children];
    const state = { battery: { level: 79 }, screen: { brightness: 40, on: false } };
    card.update({ ...kitchen, name: 'Hall', online: false, lastSeenAt: null, state });
    expect(card.el.children).toEqual(parts);
    for (const text of ['Hall', '79%', '☀ 40% (off)', 'Offline · seen never'])
      expect(card.el.textContent).toContain(text);
    expect(card.el.textContent).not.toContain('80%');

    const grid = new El('div');
    const [a, b, c] = ['a', 'b', 'c'].map((id) => deviceCard(id).el) as [El, El, El];
    arrange(grid, [a, c]);
    moved.length = 0;
    arrange(grid, [a, b, c]); // one more, in the middle
    expect(grid.children).toEqual([a, b, c]);
    expect(moved).toEqual([]);
    arrange(grid, [a, c]);
    expect(moved).toEqual([b]);
  });

  it('says what went wrong in words, without codes', () => {
    const part = js.slice(js.indexOf('const ERROR_TEXT'), js.indexOf('// End of the error texts.'));
    const words = (error: object) =>
      runInNewContext(`${part}; errorText(${JSON.stringify(error)})`) as string;
    expect(words({ code: 'device_offline', message: 'device is offline' })).toBe(
      'The panel is offline.',
    );
    expect(words({ code: 'not_found', message: 'no such device' })).toBe('No such panel.');
    expect(
      words({ code: 'busy', message: 'too many devices are signing in; try again soon' }),
    ).toBe('Too many panels are signing in; try again soon.');
    expect(words({ code: 'failed', message: 'EACCES: open /sys/device/x' })).toBe(
      'That didn’t work: EACCES: open /sys/device/x',
    );
    expect(words({})).toBe('Something went wrong.');
    // Nothing shows the code itself any more.
    expect(js).not.toMatch(/error\.code\}: /);
  });

  it('says what is wrong with the address, and what to do', () => {
    const code = js.slice(
      js.indexOf('function addressWords'),
      js.indexOf('/** Whether this browser'),
    );
    const words = runInNewContext(`${code}; addressWords`, { URL }) as (
      found: object,
      publicUrl: string,
      opened: string,
    ) => { ok: boolean; text: string };
    const at = 'https://pk.test';
    const says = (result: string, over = {}, opened = at) =>
      words({ result, detail: null, untrustedProxy: false, ...over }, at, opened);
    expect(says('ok')).toEqual({ ok: true, text: `Tablets can reach Panelkeeper at ${at}.` });
    expect(says('ok', { untrustedProxy: true })).toMatchObject({
      ok: false,
      text: expect.stringContaining('PK_TRUST_PROXY=true') as string,
    });
    expect(says('certificate', { detail: 'SELF_SIGNED' }).text).toMatch(
      /SELF_SIGNED.*Let’s Encrypt/,
    );
    expect(says('websocket').text).toContain('WebSockets');
    expect(says('unreachable', {}, 'http://192.0.2.1:8470').text).toContain('PK_PUBLIC_URL');
  });

  it('sends a time that was just picked when the page is left', () => {
    vi.useFakeTimers();
    try {
      const part = js.slice(
        js.indexOf('/** Time fields with a choice'),
        js.indexOf('/** Runs an async action from a button'),
      );
      class Field extends EventTarget {
        value = '';
      }
      const window = new EventTarget();
      const fields: Field[] = [];
      const timeInput = runInNewContext(`${part}; timeInput`, {
        window,
        document: new EventTarget(),
        Event,
        setTimeout,
        clearTimeout,
        fmtHour: String,
        h: () => {
          const field = new Field();
          fields.push(field);
          return field;
        },
      }) as (value: string, label: string) => Field;
      const box = timeInput('22:00', 'From');
      const [hour] = fields.filter((f) => f.value === '22');
      const saved: string[] = [];
      box.addEventListener('change', () => saved.push(box.value));
      hour!.value = '23';
      hour!.dispatchEvent(new Event('change'));
      expect(saved).toEqual([]);
      window.dispatchEvent(new Event('pagehide'));
      expect(saved).toEqual(['23:00']);
      // Once: not again by its own timer, nor when the page is left again.
      vi.advanceTimersByTime(5000);
      window.dispatchEvent(new Event('pagehide'));
      expect(saved).toEqual(['23:00']);
    } finally {
      vi.useRealTimers();
    }
  });

  // The agents' examples (packages/protocol/test), so the page shows what the panels do.
  it('works out the brightness as the agents do', () => {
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

  it('keeps the More menu on the screen wherever its button is', () => {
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
