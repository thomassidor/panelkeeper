import type { AgentContext } from '@panelkeeper/agent-core';
import type { InputKey } from '@panelkeeper/protocol';
import { CdpClient } from './cdp.ts';
import { errorPageUrl } from './localui.ts';
import { captureScreen, streamScreen } from './screencast.ts';

/**
 * The touch reporter runs in an isolated world, where its binding lives: the page shares the
 * DOM and its events, but can't call `pkTouch` to fake a touch (and wake the screen).
 */
const WORLD = 'panelkeeper';
const TOUCH_SCRIPT = `(() => {
  const report = () => { try { window.pkTouch(''); } catch {} };
  for (const t of ['pointerdown', 'touchstart', 'keydown']) {
    window.addEventListener(t, report, { capture: true, passive: true });
  }
})();`;

/** The black overlay, in the page's own world, where `setOverlay` evaluates. */
const PAGE_SCRIPT = `(() => {
  window.__pkOverlay = (on) => {
    let el = document.getElementById('__pk_overlay');
    if (on && !el) {
      el = document.createElement('div');
      el.id = '__pk_overlay';
      el.style.cssText = 'position:fixed;inset:0;background:#000;z-index:2147483647;cursor:none';
      const swallow = (e) => { e.preventDefault(); e.stopPropagation(); };
      for (const t of ['pointerdown', 'pointerup', 'click', 'touchstart', 'touchend', 'mousedown', 'mouseup']) {
        el.addEventListener(t, swallow, { capture: true });
      }
      (document.body || document.documentElement).appendChild(el);
    } else if (!on && el) {
      el.remove();
    }
  };
})();`;

/** What page Chrome shows, and the code on its own error page ("ERR_CONNECTION_REFUSED"). */
const PAGE_STATE = `({
  title: document.title,
  href: location.href,
  error: document.querySelector('.error-code')?.textContent.trim(),
})`;

/** What Chrome needs to press each named key (`Input.dispatchKeyEvent`). */
const KEYS: Record<InputKey, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

/**
 * The kiosk browser, driven over CDP: navigation and page state, reloads after errors, the
 * screen-off overlay, user-agent suffix and screenshots. Reconnects whenever Chrome restarts and
 * restores the page it should show.
 */
export class Kiosk {
  readonly cdp: CdpClient;
  private readonly ctx: AgentContext;
  private desiredUrl: string;
  /** The local status page, which Chrome also opens by itself at start. */
  private readonly initialUrl: string;
  /** The local page shown when the page doesn't load (localui.ts). */
  private readonly errorPage: string;
  private overlay = false;
  /** Whether our error page is showing, the only page whose `pkRetry` (Try now) counts. */
  private onErrorPage = false;
  /** The status page covers the configured one: the controller turns the panel away. */
  private statusPage = false;
  private userAgentSuffix = '';
  private reloadOnErrorS = 30;
  private reloadTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private lastConnectError: string | null = null;
  private baseUserAgent: string | null = null;
  /** Counts the pages we sent Chrome to, to tell the answer to the last one from earlier ones. */
  private navigation = 0;
  /** Chrome hasn't said yet whether the last of them loads. */
  private navigating = false;
  /** The page's size in CSS pixels while a remote touch is down. */
  private touchViewport: { width: number; height: number } | null = null;

  constructor(ctx: AgentContext, opts: { endpoint?: string; initialUrl: string }) {
    this.ctx = ctx;
    this.cdp = new CdpClient(opts.endpoint);
    this.desiredUrl = opts.initialUrl;
    this.initialUrl = opts.initialUrl;
    this.errorPage = errorPageUrl(opts.initialUrl, '', '', 0).split('?')[0]!;
    this.cdp.on('close', () => {
      if (this.stopped) return;
      this.ctx.update((s) => (s.kiosk.loaded = false));
      this.scheduleConnect(1000);
    });
    this.cdp.on('Page.loadEventFired', () => void this.onLoaded());
    this.cdp.on('Runtime.bindingCalled', (p: { name: string }) => {
      if (p.name === 'pkTouch') this.ctx.touch();
      // "Try now" on the local error page. Any page can call it, so only that page counts.
      if (p.name === 'pkRetry' && this.onErrorPage)
        void this.navigate(this.desiredUrl).catch(() => undefined);
    });
    this.cdp.on('Inspector.targetCrashed', () => this.onError('the page crashed'));
  }

  get connected(): boolean {
    return this.cdp.connected;
  }

  start(): void {
    this.stopped = false;
    this.scheduleConnect(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.cdp.close();
  }

  configure(opts: { reloadOnErrorS: number; userAgentSuffix: string }): Promise<void> {
    this.reloadOnErrorS = opts.reloadOnErrorS;
    const changed = opts.userAgentSuffix !== this.userAgentSuffix;
    this.userAgentSuffix = opts.userAgentSuffix;
    return changed && this.connected ? this.applyUserAgent() : Promise.resolve();
  }

  private scheduleConnect(delayMs: number): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.cdp.connect().then(
        () => {
          // Stopped while connecting, when there was nothing to close yet.
          if (this.stopped) return this.cdp.close();
          this.lastConnectError = null;
          return this.onConnected();
        },
        (err: unknown) => {
          // Once per kind of failure: Chrome being down for a moment is normal.
          const why = err instanceof Error ? err.message : String(err);
          if (why !== this.lastConnectError) this.ctx.log(`kiosk browser: can't connect: ${why}`);
          this.lastConnectError = why;
          this.scheduleConnect(2000);
        },
      );
    }, delayMs);
  }

  private async onConnected(): Promise<void> {
    try {
      await this.cdp.send('Page.enable');
      await this.cdp.send('Runtime.enable');
      await this.cdp.send('Inspector.enable').catch(() => undefined);
      await this.cdp.send('Runtime.addBinding', { name: 'pkTouch', executionContextName: WORLD });
      await this.cdp.send('Runtime.addBinding', { name: 'pkRetry' });
      await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: TOUCH_SCRIPT,
        worldName: WORLD,
      });
      await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SCRIPT });
      await this.cdp.send('Runtime.evaluate', { expression: PAGE_SCRIPT });
      await this.reportTouchesNow();
      await this.applyUserAgent();
      this.ctx.log('kiosk browser connected');
    } catch (err) {
      this.ctx.log(`kiosk setup failed: ${String(err)}`);
      this.cdp.close();
      return;
    }
    try {
      if (this.statusPage) await this.open(this.initialUrl);
      else await this.navigate(this.desiredUrl);
    } catch (err) {
      // A page that is slow to answer isn't a broken connection: it may still load.
      this.ctx.log(`kiosk: ${String(err)} (${this.desiredUrl})`);
    }
  }

  /** The page already open when we connect gets the touch reporter too; later ones get it on load. */
  private async reportTouchesNow(): Promise<void> {
    try {
      const { frameTree } = await this.cdp.send<{ frameTree: { frame: { id: string } } }>(
        'Page.getFrameTree',
      );
      const { executionContextId } = await this.cdp.send<{ executionContextId: number }>(
        'Page.createIsolatedWorld',
        { frameId: frameTree.frame.id, worldName: WORLD },
      );
      await this.cdp.send('Runtime.evaluate', {
        expression: TOUCH_SCRIPT,
        contextId: executionContextId,
      });
    } catch {
      // We navigate right after connecting, and the new page gets it then.
    }
  }

  private async applyUserAgent(): Promise<void> {
    if (!this.baseUserAgent) {
      const v = await this.cdp.send<{ userAgent: string }>('Browser.getVersion');
      this.baseUserAgent = v.userAgent.replace('HeadlessChrome', 'Chrome');
    }
    const ua = this.userAgentSuffix
      ? `${this.baseUserAgent} ${this.userAgentSuffix}`
      : this.baseUserAgent;
    await this.cdp.send('Network.setUserAgentOverride', { userAgent: ua });
  }

  /**
   * Shows `url`. Offline (Chrome not up yet), or while the status page covers it, it's remembered
   * and loaded once it can be.
   */
  async navigate(url: string): Promise<void> {
    this.desiredUrl = url;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    this.ctx.update((s) => (s.kiosk = { url, title: null, loaded: false, lastError: null }));
    if (!this.connected || this.statusPage) return;
    const error = await this.open(url);
    if (error) this.onError(error);
  }

  /** Sends Chrome to `url`. Returns why it can't load, unless we sent it elsewhere meanwhile. */
  private async open(url: string): Promise<string | null> {
    const mine = ++this.navigation;
    this.navigating = true;
    try {
      const res = await this.cdp.send<{ errorText?: string }>('Page.navigate', { url });
      // Chrome drops a page that is still loading (ERR_ABORTED): no news about the one after it.
      return mine === this.navigation ? (res.errorText ?? null) : null;
    } finally {
      if (mine === this.navigation) this.navigating = false;
    }
  }

  /**
   * Covers the configured page with the local status page, which says why (protocol §1: the
   * controller doesn't know the panel, or wants a newer agent), or goes back to the page.
   */
  async showStatusPage(on: boolean): Promise<void> {
    if (on === this.statusPage) return;
    this.statusPage = on;
    if (!on) return this.navigate(this.desiredUrl);
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    if (this.connected) await this.open(this.initialUrl);
  }

  async reload(hard: boolean): Promise<void> {
    if (!this.connected) throw new Error('the kiosk browser is not running');
    // Instead of our error page: the page that didn't load.
    if (this.onErrorPage && !this.statusPage) return this.navigate(this.desiredUrl);
    this.ctx.update((s) => (s.kiosk.loaded = false));
    await this.cdp.send('Page.reload', { ignoreCache: hard });
  }

  async clearCache(): Promise<void> {
    await this.cdp.send('Network.enable');
    await this.cdp.send('Network.clearBrowserCache');
  }

  /** Covers the page with black and swallows touches (screen "off"), or removes the cover. */
  async setOverlay(on: boolean): Promise<void> {
    this.overlay = on;
    if (this.connected) await this.applyOverlay();
  }

  private async applyOverlay(): Promise<void> {
    await this.cdp.send('Runtime.evaluate', {
      expression: `window.__pkOverlay && window.__pkOverlay(${this.overlay})`,
    });
  }

  private async onLoaded(): Promise<void> {
    try {
      const r = await this.cdp.send<{
        result: { value?: { title: string; href: string; error?: string } };
      }>('Runtime.evaluate', { expression: PAGE_STATE, returnByValue: true });
      const page = r.result.value;
      if (this.overlay) await this.applyOverlay(); // on every page, the local ones too
      this.onErrorPage = page?.href.startsWith(this.errorPage) ?? false;
      if (this.statusPage) return;
      // Error pages (chrome-error://, and ours) also fire load; keep the error then.
      if (this.onErrorPage) return;
      if (page?.href.startsWith('chrome-error://')) {
        // A reload that failed, or the page going elsewhere by itself: nothing else tells us.
        if (!this.navigating && !this.ctx.state.kiosk.lastError)
          this.onError(page.error ? `net::${page.error}` : "the page didn't load");
        return;
      }
      // Chrome opens the status page from its command line, and that load can finish after we
      // navigated elsewhere (we connect as soon as DevTools answers). Go where we meant to.
      if (page?.href === this.initialUrl && this.desiredUrl !== this.initialUrl) {
        this.ctx.log('kiosk: the start page loaded over the configured page; navigating again');
        await this.navigate(this.desiredUrl);
        return;
      }
      this.ctx.update((s) => {
        s.kiosk.title = page?.title || null;
        s.kiosk.loaded = true;
        s.kiosk.lastError = null;
      });
      this.ctx.event('kiosk.loaded', { url: this.desiredUrl, title: page?.title ?? '' });
    } catch (err) {
      this.ctx.log(`kiosk: reading page state failed: ${String(err)}`);
    }
  }

  private onError(message: string): void {
    if (this.statusPage) return;
    this.ctx.log(`kiosk: ${message} (${this.desiredUrl})`);
    this.ctx.update((s) => {
      s.kiosk.loaded = false;
      s.kiosk.lastError = message;
    });
    this.ctx.event('kiosk.error', { url: this.desiredUrl, message });
    // Our own page in place of Chrome's (docs/design.md §6). Not after a crash of that page itself.
    if (this.connected && message !== 'the page crashed') {
      const page = errorPageUrl(this.initialUrl, this.desiredUrl, message, this.reloadOnErrorS);
      void this.open(page).catch(() => undefined);
    }
    if (this.reloadOnErrorS > 0 && !this.reloadTimer) {
      this.reloadTimer = setTimeout(() => {
        this.reloadTimer = null;
        void this.navigate(this.desiredUrl).catch(() => undefined);
      }, this.reloadOnErrorS * 1000);
    }
  }

  /**
   * A remote touch (protocol Decision 17). `x` and `y` are fractions of the screen picture, which
   * is the page's viewport (screencast.ts), so they scale by the page's size in CSS pixels.
   */
  async touch(action: 'down' | 'move' | 'up', x: number, y: number): Promise<void> {
    if (!this.connected) throw new Error('the kiosk browser is not running');
    if (action === 'down' || !this.touchViewport) {
      const r = await this.cdp.send<{ result: { value: { width: number; height: number } } }>(
        'Runtime.evaluate',
        { expression: '({ width: innerWidth, height: innerHeight })', returnByValue: true },
      );
      this.touchViewport = r.result.value;
    }
    const point = { x: x * this.touchViewport.width, y: y * this.touchViewport.height };
    const type = { down: 'touchStart', move: 'touchMove', up: 'touchEnd' }[action];
    await this.cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: action === 'up' ? [] : [point],
    });
    if (action === 'up') this.touchViewport = null;
  }

  /** A named key, or text typed into whatever has focus (protocol Decision 17). */
  async key(input: { key: InputKey } | { text: string }): Promise<void> {
    if (!this.connected) throw new Error('the kiosk browser is not running');
    if ('text' in input) {
      await this.cdp.send('Input.insertText', { text: input.text });
      return;
    }
    const k = KEYS[input.key];
    const common = { key: input.key, code: k.code, windowsVirtualKeyCode: k.keyCode };
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: k.text ? 'keyDown' : 'rawKeyDown',
      ...common,
      ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}),
    });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
  }

  /** A JPEG of exactly what the kiosk shows, at most `maxWidth` pixels wide. */
  screenshot(maxWidth: number, quality: number): Promise<Buffer> {
    if (!this.connected) return Promise.reject(new Error('the kiosk browser is not running'));
    return captureScreen({ endpoint: this.cdp.endpoint, maxWidth, quality });
  }

  /** Streams what the kiosk shows. Returns a function that stops it. */
  stream(
    opts: { maxWidth: number; quality: number; fps: number },
    onFrame: (jpeg: Buffer, capturedAt: number) => void,
  ): () => void {
    return streamScreen({ ...opts, endpoint: this.cdp.endpoint }, onFrame);
  }
}
