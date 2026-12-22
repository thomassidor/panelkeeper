// The Linux agent end to end: AgentCore + LinuxDriver against the stub controller, a fake
// Chrome (DevTools protocol) and a fake /sys with a backlight.
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { AgentCore, isKeyframe } from '@panelkeeper/agent-core';
import type { PersonDetector } from '@panelkeeper/detect';
import { FrameKind, type MediaFrame } from '@panelkeeper/protocol';
import { StubController, renderTestPattern } from '@panelkeeper/simulator';
import { rawText } from '../src/cdp.ts';
import { LinuxDriver } from '../src/driver.ts';
import type { Encoder } from '../src/encoder.ts';
import { Kiosk } from '../src/kiosk.ts';
import type { DetectionOptions } from '../src/detection.ts';

/** Just enough of Chrome's DevTools protocol for the kiosk module. */
class FakeChrome {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  url = 'about:blank';
  overlay = false;
  /** The page's server is down: a reload ends on Chrome's own error page. */
  down = false;
  /** Called when somebody asks for its pages, the first step of connecting. */
  onList: () => void = () => undefined;
  /** Answers the navigation to a slow page, which only another one ends. */
  private abort: (() => void) | null = null;
  private server!: Server;
  private wss = new WebSocketServer({ noServer: true });
  private socket: WebSocket | null = null;
  endpoint = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.onList();
      const port = (this.server.address() as { port: number }).port;
      res.end(
        JSON.stringify([
          { type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` },
        ]),
      );
    });
    this.server.on('upgrade', (req, sock, head) =>
      this.wss.handleUpgrade(req, sock, head, (ws) => this.onSocket(ws)),
    );
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.endpoint = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  async stop(): Promise<void> {
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    await new Promise((r) => this.server.close(r));
  }

  /** Chrome finishes loading its start page (from its command line) late, over ours. */
  lateStartPage(url: string): void {
    this.url = url;
    this.emit('Page.loadEventFired', {});
  }

  /** The user taps the page. */
  tap(): void {
    this.emit('Runtime.bindingCalled', { name: 'pkTouch', payload: '' });
  }

  /** The user presses Try now on the local error page. */
  tryNow(): void {
    this.emit('Runtime.bindingCalled', { name: 'pkRetry', payload: '' });
  }

  /** Chrome shows its own error page, without anybody having asked for a page. */
  failByItself(code: string): void {
    this.url = 'chrome-error://chromewebdata/';
    this.errorCode = code;
    this.emit('Page.loadEventFired', {});
  }
  private errorCode = '';

  private emit(method: string, params: unknown): void {
    this.socket?.send(JSON.stringify({ method, params }));
  }

  private onSocket(ws: WebSocket): void {
    ws.on('message', (data) => {
      const {
        id,
        method,
        params = {},
      } = JSON.parse(rawText(data)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      this.calls.push({ method, params });
      const reply = (result: unknown) => ws.send(JSON.stringify({ id, result }));
      switch (method) {
        case 'Runtime.addBinding': // the agent's main connection; screencasts have their own
          this.socket = ws;
          return reply({});
        case 'Browser.getVersion':
          return reply({ userAgent: 'Mozilla/5.0 Chrome/140' });
        case 'Page.navigate':
          this.abort?.();
          this.abort = null;
          if (new URL(String(params.url)).hostname.includes('slow')) {
            this.abort = () => reply({ frameId: 'f', errorText: 'net::ERR_ABORTED' });
            return;
          }
          this.url = String(params.url);
          // The host, not the whole address: the error page names the page that failed.
          if (new URL(this.url).hostname.includes('unreachable'))
            return reply({ frameId: 'f', errorText: 'net::ERR_NAME_NOT_RESOLVED' });
          reply({ frameId: 'f' });
          return setTimeout(() => this.emit('Page.loadEventFired', {}), 10);
        case 'Page.reload':
          reply({});
          return this.down
            ? this.failByItself('ERR_CONNECTION_REFUSED')
            : this.emit('Page.loadEventFired', {});
        case 'Runtime.evaluate': {
          const expr = String(params.expression);
          if (expr.includes('document.title')) {
            const error = this.url.startsWith('chrome-error://') ? this.errorCode : undefined;
            return reply({ result: { value: { title: 'Fake page', href: this.url, error } } });
          }
          if (expr.includes('innerWidth'))
            return reply({ result: { value: { width: 400, height: 640 } } });
          if (expr.includes('screen.width'))
            // At a zoom of 1.1, say: never quite whole.
            return reply({ result: { value: { width: 800.4, height: 1279.6 } } });
          const m = /__pkOverlay\((true|false)\)/.exec(expr);
          if (m) this.overlay = m[1] === 'true';
          return reply({ result: {} });
        }
        case 'Page.startScreencast': {
          reply({});
          // Like Chrome on a still page: one frame, and no more until the page changes.
          const width = Math.min(800, Number(params.maxWidth));
          const jpeg = renderTestPattern({
            kind: 'screen',
            width,
            height: Math.round(width * 1.6),
            quality: Number(params.quality),
            label: 'fake chrome',
            seed: 3,
          });
          const frame = { data: jpeg.toString('base64'), metadata: {}, sessionId: 1 };
          return ws.send(JSON.stringify({ method: 'Page.screencastFrame', params: frame }));
        }
        default:
          return reply({});
      }
    });
  }
}

let root: string;
let stub: StubController;
let chrome: FakeChrome;
let agent: AgentCore;
let driver: LinuxDriver;
let deviceId: string;
let controllerUrl: string;
const reboots: string[] = [];
const sys = (p: string) => join(root, 'sys', p);
const put = (p: string, v: string | number) => {
  mkdirSync(dirname(sys(p)), { recursive: true });
  writeFileSync(sys(p), `${v}\n`);
};
const brightness = () =>
  readFileSync(sys('class/backlight/intel_backlight/brightness'), 'utf8').trim();
const until = async <T>(fn: () => T, what: string, ms = 3000): Promise<NonNullable<T>> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const cmd = async (name: string, params: Record<string, unknown> = {}) =>
  await stub.command(deviceId, name, params);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'pk-agent-'));
  put('class/backlight/intel_backlight/max_brightness', 1000);
  put('class/backlight/intel_backlight/brightness', 1000);
  put('class/backlight/intel_backlight/type', 'raw');
  put('class/power_supply/BAT0/type', 'Battery');
  put('class/power_supply/BAT0/capacity', 77);
  put('class/power_supply/BAT0/status', 'Discharging');
  put('class/power_supply/BAT0/charge_control_end_threshold', 100);
  put('bus/iio/devices/iio:device0/in_illuminance_raw', 120);
  put('class/dmi/id/sys_vendor', 'Dell Inc.');
  put('class/dmi/id/product_name', 'Venue 11 Pro 7130 vPro');

  chrome = new FakeChrome();
  await chrome.start();
  stub = new StubController();
  controllerUrl = await stub.listen();
  stub.addToken('pk_enr_linux');

  driver = new LinuxDriver({
    paths: {
      sys: join(root, 'sys'),
      proc: join(root, 'proc'),
      dev: join(root, 'dev'),
      etc: join(root, 'etc'),
      state: join(root, 'state'),
      opt: join(root, 'opt'),
      updater: join(root, 'updater'),
    },
    agentVersion: '0.1.0-test',
    cdpEndpoint: chrome.endpoint,
    initialUrl: 'http://127.0.0.1:8471/',
    system: {
      reboot: () => (reboots.push('reboot'), Promise.resolve()),
      restartAgent: () => (reboots.push('restart'), Promise.resolve()),
      restartKiosk: () => (reboots.push('kiosk'), Promise.resolve()),
    },
  });
  agent = new AgentCore(driver, {
    controllerUrl,
    name: 'hallway',
    enrollmentToken: 'pk_enr_linux',
    timing: { statePatchDebounceMs: 10, scheduleTickMs: 100 },
  });
  const hello = stub.waitFor((m) => m.type === 'hello');
  await agent.start();
  deviceId = (await hello).deviceId;
});

afterAll(async () => {
  await agent.stop();
  await stub.close();
  await chrome.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('Linux agent', () => {
  it('enrolls and reports the hardware it found', () => {
    const hello = stub.devices.get(deviceId)!.hello!;
    expect(hello.platform).toBe('linux');
    expect(hello.capabilities).toEqual(
      expect.arrayContaining([
        'display.brightness',
        'display.power',
        'kiosk',
        'screen.capture',
        'display.light',
        'system.exec',
      ]),
    );
    expect(hello.capabilities).not.toContain('camera');
    expect(hello.capabilities).not.toContain('agent.update'); // no updater here
    expect(agent.state.battery.level).toBe(77);
  });

  it('reports the light in the room, and again when it changes enough to matter', async () => {
    const light = () => agent.state.screen.lightLux;
    expect(light()).toBe(120);
    put('bus/iio/devices/iio:device0/in_illuminance_raw', 125);
    await new Promise((r) => setTimeout(r, 300)); // a few ticks
    expect(light()).toBe(120);
    put('bus/iio/devices/iio:device0/in_illuminance_raw', 8.26);
    await until(() => light() === 8.3, 'the new reading');
    await until(
      () =>
        stub.devices
          .get(deviceId)!
          .messages.some((m) => m.type === 'state.patch' && m.state.screen?.lightLux === 8.3),
      'its state.patch',
    );
  });

  it('applies config: loads the URL in Chrome, sets the backlight, writes kiosk.env', async () => {
    const applied = await until(
      () =>
        stub.devices
          .get(deviceId)!
          .messages.find((m) => m.type === 'config.applied' && m.configVersion === 1),
      'config.applied v1',
    );
    expect(applied).toMatchObject({ ok: true, errors: [] });
    await until(() => chrome.url === 'https://example.com/', 'navigation');
    await until(
      () => agent.state.kiosk.loaded && agent.state.kiosk.title === 'Fake page',
      'page state',
    );
    expect(brightness()).toBe(String(10 * stub.devices.get(deviceId)!.config.display.brightness));
    expect(readFileSync(join(root, 'state/kiosk.env'), 'utf8')).toContain('PK_ROTATION=normal');
  });

  it("goes back to the configured page if Chrome's start page loads over it", async () => {
    const navigations = () => chrome.calls.filter((c) => c.method === 'Page.navigate').length;
    const before = navigations();
    chrome.lateStartPage('http://127.0.0.1:8471/');
    await until(() => navigations() > before, 're-navigation');
    await until(
      () => chrome.url === 'https://example.com/' && agent.state.kiosk.loaded,
      'configured page',
    );
    expect(agent.state.kiosk.url).toBe('https://example.com/');
  });

  it('covers the page with the status page while the controller turns it away, then goes back', async () => {
    await until(() => chrome.url === 'https://example.com/', 'configured page');
    await driver.kiosk.showStatusPage(true);
    expect(chrome.url).toBe('http://127.0.0.1:8471/');
    // The status page loading doesn't send it back to the configured page, nor does a reload.
    chrome.lateStartPage('http://127.0.0.1:8471/');
    await driver.kiosk.navigate('https://example.com/');
    await new Promise((r) => setTimeout(r, 50));
    expect(chrome.url).toBe('http://127.0.0.1:8471/');
    await driver.kiosk.showStatusPage(false);
    await until(
      () => chrome.url === 'https://example.com/' && agent.state.kiosk.loaded,
      'configured page again',
    );
  });

  it("shows its own error page when the page doesn't load, and loads it again on Try now", async () => {
    const page = 'https://unreachable.example/dash';
    expect((await cmd('kiosk.loadUrl', { url: page })).ok).toBe(true);
    await until(() => chrome.url.startsWith('http://127.0.0.1:8471/error?'), 'error page');
    const shown = new URL(chrome.url).searchParams;
    expect(shown.get('url')).toBe(page);
    expect(shown.get('why')).toBe('net::ERR_NAME_NOT_RESOLVED');
    await new Promise((r) => setTimeout(r, 50)); // the error page's own load event
    expect(agent.state.kiosk).toMatchObject({
      url: page,
      loaded: false,
      lastError: 'net::ERR_NAME_NOT_RESOLVED',
    });

    const tries = () => chrome.calls.filter((c) => c.params.url === page).length;
    const before = tries();
    chrome.tryNow();
    await until(() => tries() > before, 'Try now');

    expect((await cmd('kiosk.loadUrl', { url: 'https://example.com/' })).ok).toBe(true);
    await until(() => chrome.url === 'https://example.com/' && agent.state.kiosk.loaded, 'back');

    // Any other page could call the binding too: only the error page's Try now counts.
    const navigations = () => chrome.calls.filter((c) => c.method === 'Page.navigate').length;
    const settled = navigations();
    chrome.tryNow();
    await new Promise((r) => setTimeout(r, 50));
    expect(navigations()).toBe(settled);
  });

  const loadAgain = async () => {
    expect((await cmd('kiosk.loadUrl', { url: 'https://example.com/' })).ok).toBe(true);
    await until(() => chrome.url === 'https://example.com/' && agent.state.kiosk.loaded, 'back');
  };

  it('notices a reload that fails, and one that the page did by itself', async () => {
    chrome.down = true;
    expect((await cmd('kiosk.reload')).ok).toBe(true);
    await until(() => chrome.url.startsWith('http://127.0.0.1:8471/error?'), 'error page');
    expect(new URL(chrome.url).searchParams.get('why')).toBe('net::ERR_CONNECTION_REFUSED');
    expect(agent.state.kiosk).toMatchObject({
      url: 'https://example.com/',
      loaded: false,
      lastError: 'net::ERR_CONNECTION_REFUSED',
    });

    // Reloading from the admin page means the page, not the error page in its place.
    await new Promise((r) => setTimeout(r, 50)); // the error page's own load event
    chrome.down = false;
    expect((await cmd('kiosk.reload')).ok).toBe(true);
    await until(() => chrome.url === 'https://example.com/' && agent.state.kiosk.loaded, 'page');
    expect(agent.state.kiosk.lastError).toBeNull();

    chrome.failByItself('');
    await until(() => chrome.url.startsWith('http://127.0.0.1:8471/error?'), 'error page');
    expect(agent.state.kiosk.lastError).toBe("the page didn't load");
    await loadAgain();
  });

  it("isn't put off a new page by the slow one it replaces", async () => {
    const slow = driver.kiosk.navigate('https://slow.example/');
    await until(() => chrome.calls.some((c) => c.params.url === 'https://slow.example/'), 'slow');
    await loadAgain();
    await slow;
    await new Promise((r) => setTimeout(r, 50));
    expect(chrome.url).toBe('https://example.com/');
    expect(agent.state.kiosk).toMatchObject({ loaded: true, lastError: null });
  });

  it('keeps the screen black when the error page comes while it is off', async () => {
    expect((await cmd('display.setPower', { on: false })).ok).toBe(true);
    chrome.overlay = false; // a new page starts without it
    expect((await cmd('kiosk.loadUrl', { url: 'https://unreachable.example/' })).ok).toBe(true);
    await until(() => chrome.url.startsWith('http://127.0.0.1:8471/error?'), 'error page');
    await until(() => chrome.overlay, 'the overlay on the error page');
    expect((await cmd('display.setPower', { on: true })).ok).toBe(true);
    await loadAgain();
  });

  it('lets go of Chrome when it is stopped while connecting', async () => {
    const other = new FakeChrome();
    await other.start();
    try {
      const initialUrl = 'http://127.0.0.1:8471/';
      const kiosk = new Kiosk(agent.context, { endpoint: other.endpoint, initialUrl });
      const asked = new Promise<void>((resolve) => {
        other.onList = () => {
          kiosk.stop();
          resolve();
        };
      });
      kiosk.start();
      await asked;
      await new Promise((r) => setTimeout(r, 200));
      expect(kiosk.connected).toBe(false);
      expect(other.calls).toEqual([]);
    } finally {
      await other.stop();
    }
  });

  it("keeps the touch reporter out of the page's reach", () => {
    // Bound only in an isolated world, so a page can't pretend to be touched.
    expect(chrome.calls).toContainEqual({
      method: 'Runtime.addBinding',
      params: { name: 'pkTouch', executionContextName: 'panelkeeper' },
    });
    const scripts = chrome.calls.filter(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument',
    );
    const reporter = scripts.find((c) => String(c.params.source).includes('pkTouch'));
    expect(reporter?.params.worldName).toBe('panelkeeper');
  });

  it('applies the rest of a config when one part fails, and says which', async () => {
    const kiosk = (driver as unknown as { kiosk: { configure: () => Promise<void> } }).kiosk;
    const configure = kiosk.configure;
    kiosk.configure = () => Promise.reject(new Error('DevTools timed out'));
    try {
      const v = stub.pushConfig(deviceId, {
        linux: { ...stub.devices.get(deviceId)!.config.linux, chargeLimit: 70 },
      });
      const { message } = await stub.waitFor(
        (m) => m.type === 'config.applied' && m.configVersion === v,
      );
      expect(message).toMatchObject({ ok: false });
      expect(JSON.stringify(message)).toContain('DevTools timed out');
      expect(
        readFileSync(sys('class/power_supply/BAT0/charge_control_end_threshold'), 'utf8'),
      ).toBe('70');
    } finally {
      kiosk.configure = configure;
    }
  });

  it('restarts the kiosk browser when rotation changes', async () => {
    const v = stub.pushConfig(deviceId, {
      linux: { ...stub.devices.get(deviceId)!.config.linux, rotation: '90' },
    });
    await stub.waitFor((m) => m.type === 'config.applied' && m.configVersion === v);
    expect(reboots).toContain('kiosk');
    // Read again after that, in whole pixels: the controller refuses a hello with anything else.
    expect((await driver.identity()).display).toEqual({ width: 800, height: 1280 });
  });

  it('sets brightness, blanks the screen and wakes on a tap', async () => {
    expect((await cmd('display.setBrightness', { value: 30 })).ok).toBe(true);
    expect(brightness()).toBe('300');
    stub.pushConfig(deviceId, {
      display: { ...stub.devices.get(deviceId)!.config.display, wakeOnTouch: true },
    });
    expect((await cmd('display.setPower', { on: false })).ok).toBe(true);
    expect(brightness()).toBe('0');
    expect(chrome.overlay).toBe(true);
    chrome.tap();
    await until(() => agent.state.screen.on === true, 'wake on touch');
    expect(brightness()).toBe('300');
    expect(chrome.overlay).toBe(false);
  });

  it('captures the kiosk page as a scaled JPEG, without disturbing the display', async () => {
    const frame = stub.waitForFrame(() => true);
    const res = await cmd('screen.capture', { maxWidth: 400, quality: 60 });
    expect(res.ok).toBe(true);
    const { frame: f } = await frame;
    expect(f.kind).toBe(FrameKind.Screen);
    expect([f.payload[0], f.payload[1]]).toEqual([0xff, 0xd8]);
    const cast = chrome.calls.filter((c) => c.method === 'Page.startScreencast').at(-1)!;
    expect(cast.params).toMatchObject({ maxWidth: 400, quality: 60 });
    // A scaled captureScreenshot makes the real display flicker (Decision 5).
    expect(chrome.calls.map((c) => c.method)).not.toContain('Page.captureScreenshot');
  });

  it('streams the screen while kept alive, even when the page is still', async () => {
    let frames = 0;
    const onFrame = () => frames++;
    stub.on('frame', onFrame);
    expect(
      (await cmd('screen.stream.start', { streamId: 'scr1', fps: 10, maxWidth: 200 })).ok,
    ).toBe(true);
    await until(() => frames >= 3, 'stream frames', 5000);
    expect((await cmd('screen.stream.stop', { streamId: 'scr1' })).ok).toBe(true);
    stub.off('frame', onFrame);
    expect(agent.activeStreams).toEqual([]);
  });

  it('passes remote touches and keys to Chrome, in page pixels', async () => {
    const like = (fields: Record<string, unknown>) => expect.objectContaining(fields) as unknown;
    expect(stub.devices.get(deviceId)!.hello!.capabilities).toContain('input');
    const from = chrome.calls.length;
    for (const [name, params] of [
      ['input.touch', { action: 'down', x: 0.5, y: 0.25 }],
      ['input.touch', { action: 'move', x: 0.25, y: 0.5 }],
      ['input.touch', { action: 'up', x: 0.25, y: 0.5 }],
      ['input.key', { text: 'hej æøå' }],
      ['input.key', { key: 'Enter' }],
      ['input.key', { key: 'Backspace' }],
    ] as const)
      expect(await cmd(name, params)).toMatchObject({ ok: true });
    const input = chrome.calls.slice(from).filter((c) => c.method.startsWith('Input.'));
    expect(input).toEqual([
      {
        method: 'Input.dispatchTouchEvent',
        params: { type: 'touchStart', touchPoints: [{ x: 200, y: 160 }] },
      },
      {
        method: 'Input.dispatchTouchEvent',
        params: { type: 'touchMove', touchPoints: [{ x: 100, y: 320 }] },
      },
      { method: 'Input.dispatchTouchEvent', params: { type: 'touchEnd', touchPoints: [] } },
      { method: 'Input.insertText', params: { text: 'hej æøå' } },
      {
        method: 'Input.dispatchKeyEvent',
        params: like({
          type: 'keyDown',
          key: 'Enter',
          text: '\r',
          windowsVirtualKeyCode: 13,
        }),
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: like({ type: 'keyUp', key: 'Enter' }),
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: like({
          type: 'rawKeyDown',
          key: 'Backspace',
          windowsVirtualKeyCode: 8,
        }),
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: like({ type: 'keyUp', key: 'Backspace' }),
      },
    ]);
  });

  it('refuses camera and exec as configured, and reboots after answering', async () => {
    expect(await cmd('camera.snapshot')).toMatchObject({
      ok: false,
      error: { code: 'not_supported' },
    });
    expect(await cmd('system.exec', { cmd: ['id'], timeoutMs: 1000 })).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect((await cmd('device.reboot')).ok).toBe(true);
    await until(() => reboots.includes('reboot'), 'reboot call');
  });
});

// Its own agent, as the one above has no camera.
describe('Linux agent with a camera', () => {
  const start = async (encoder: Encoder | null, token: string, detection?: DetectionOptions) => {
    const dir = mkdtempSync(join(root, 'cam-'));
    mkdirSync(join(dir, 'sys/class/video4linux/video0'), { recursive: true });
    writeFileSync(join(dir, 'sys/class/video4linux/video0/name'), 'Webcam\n');
    stub.addToken(token);
    const inputs = [['-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15', '-q:v', '3']];
    const lines: string[] = [];
    const a = new AgentCore(
      new LinuxDriver({
        paths: {
          sys: join(dir, 'sys'),
          proc: join(dir, 'proc'),
          dev: join(dir, 'dev'),
          etc: join(dir, 'etc'),
          state: join(dir, 'state'),
          opt: join(dir, 'opt'),
          updater: join(dir, 'updater'),
        },
        agentVersion: '0.1.0-test',
        cdpEndpoint: chrome.endpoint,
        initialUrl: 'http://127.0.0.1:8471/',
        video: { inputs: () => inputs, encoder },
        detection,
      }),
      {
        controllerUrl,
        name: 'kitchen',
        enrollmentToken: token,
        timing: { telemetryIntervalMs: 200 },
        log: (line) => lines.push(line),
      },
    );
    const hello = stub.waitFor((m) => m.type === 'hello');
    await a.start();
    const id = (await hello).deviceId;
    return { a, id, lines, dir, caps: stub.devices.get(id)!.hello!.capabilities };
  };
  const params = { streamId: 'cam1', fps: 15, codec: 'h264' };

  it('encodes its video, and takes pictures meanwhile', async () => {
    const software = {
      device: [],
      filter: 'format=yuv420p',
      codec: ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency'],
    };
    const { a, id, lines, caps } = await start(software, 'pk_enr_cam');
    try {
      expect(caps).toEqual(expect.arrayContaining(['camera', 'camera.h264']));
      const frames: Buffer[] = [];
      stub.on('frame', ({ frame }: { frame: MediaFrame }) => {
        if (frame.id === 'cam1') frames.push(Buffer.from(frame.payload));
      });
      expect((await stub.command(id, 'camera.stream.start', params)).ok).toBe(true);
      await until(() => frames.length > 5, 'video', 8000);
      expect(isKeyframe(frames[0]!)).toBe(true);
      expect((await stub.command(id, 'camera.snapshot', { maxWidth: 320 })).ok).toBe(true);
      const before = frames.length;
      await until(() => frames.length > before + 5, 'more video', 8000);
      expect((await stub.command(id, 'camera.stream.stop', { streamId: 'cam1' })).ok).toBe(true);
      await until(() => lines.some((l) => l.includes('closed')), 'the camera closing');
      expect(lines.filter((l) => l.includes('opened'))).toHaveLength(1);
    } finally {
      await a.stop();
    }
  }, 30_000);

  it('finds a camera, a battery and a touchscreen that turn up after it started', async () => {
    const { a, id, lines, dir } = await start(null, 'pk_enr_late');
    const later = (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), `${text}\n`);
    };
    const said = (what: string) => lines.filter((l) => l.includes(what)).length;
    try {
      const hellos = () => stub.devices.get(id)!.hello!.cameras.map((c) => c.id);
      expect(hellos()).toEqual(['video0']);
      expect(a.state.battery.level).toBeNull();
      await until(() => a.config, 'the config');

      later('sys/class/video4linux/video2/name', 'Webcam');
      later('sys/class/power_supply/BAT0/charge_control_end_threshold', '100');
      later('sys/class/power_supply/BAT0/capacity', '64');
      later('sys/class/power_supply/BAT0/type', 'Battery');
      const fifo = join(dir, 'dev/input/event5');
      mkdirSync(dirname(fifo), { recursive: true });
      execFileSync('mkfifo', [fifo]);
      const held = openSync(fifo, 'r+'); // so that opening it to read doesn't wait
      later(
        'proc/bus/input/devices',
        'N: Name="Touch"\nH: Handlers=event5\nB: ABS=660800000000003',
      );
      try {
        await until(() => hellos().length === 2, 'a hello with both cameras', 10_000);
        expect(hellos()).toEqual(['video0', 'video2']);
        expect(a.state.battery.level).toBe(64);
        const limit = join(dir, 'sys/class/power_supply/BAT0/charge_control_end_threshold');
        const wanted = String(a.config!.linux.chargeLimit);
        await until(() => readFileSync(limit, 'utf8').trim() === wanted, 'the charge limit');
        await until(() => said('touchscreen: Touch') === 1, 'the touch reader');
        expect(said('new camera')).toBe(1);

        // Its reader dies, and is started again.
        execFileSync('pkill', ['-x', 'cat', '-P', String(process.pid)]);
        await until(() => said('touch reader stopped') === 1, 'the reader ending');
        await until(() => said('touchscreen: Touch') === 2, 'another reader');
      } finally {
        closeSync(held);
      }
    } finally {
      await a.stop();
    }
  }, 30_000);

  it('watches its camera for people, and wakes the screen for them', async () => {
    const scene = { person: false, looked: 0 };
    const detector = {
      detect: () => {
        scene.looked++;
        return Promise.resolve(
          scene.person ? [{ score: 0.9, x: 0, y: 0, width: 1, height: 1 }] : [],
        );
      },
    } as unknown as PersonDetector;
    const { a, id, lines, caps } = await start(null, 'pk_enr_cam3', {
      load: () => Promise.resolve(detector),
      goneAfterMs: 300,
    });
    const person = (present: boolean) =>
      stub.waitFor(
        (m, from) =>
          from === id &&
          m.type === 'event' &&
          m.event === 'person' &&
          (m.data as { present: boolean }).present === present,
        8000,
      );
    const screen = () => a.state.screen.on;
    try {
      expect(caps).toContain('camera.detect');
      await stub.command(id, 'display.setPower', { on: false });
      await until(() => screen() === false, 'screen off');
      stub.pushConfig(id, {
        detection: { cameraId: 'video0', where: 'auto', wakeScreen: true },
      });
      await until(() => scene.looked > 0, 'pictures looked at', 8000);
      const came = person(true);
      scene.person = true;
      expect((await came).message).toMatchObject({
        data: { cameraId: 'video0', present: true, score: 0.9 },
      });
      await until(() => screen() === true, 'screen woken');
      const left = person(false);
      scene.person = false;
      await left;
      await until(() => screen() === false, 'screen off again');

      // Turning the camera starts the watch again, so it looks at upright pictures.
      const watching = () => lines.filter((l) => l.includes('watching video0')).length;
      expect(watching()).toBe(1);
      stub.pushConfig(id, {
        detection: { cameraId: 'video0', where: 'auto', wakeScreen: true },
        cameras: { video0: { rotation: '180' } },
      });
      await until(() => watching() === 2, 'watching again', 8000);

      // Left to the controller: the camera closes.
      stub.pushConfig(id, {
        detection: { cameraId: 'video0', where: 'controller', wakeScreen: true },
      });
      await until(() => lines.some((l) => l.includes('closed')), 'the camera closing', 8000);
    } finally {
      await a.stop();
    }
  }, 30_000);

  it('leaves the encoding to the controller if it has no encoder', async () => {
    const { a, id, caps } = await start(null, 'pk_enr_cam2');
    try {
      expect(caps).toContain('camera');
      expect(caps).not.toContain('camera.h264');
      expect(await stub.command(id, 'camera.stream.start', params)).toMatchObject({
        ok: false,
        error: { code: 'not_supported' },
      });
    } finally {
      await a.stop();
    }
  });
});
