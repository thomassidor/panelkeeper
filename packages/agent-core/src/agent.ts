import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  CloseCode,
  Commands,
  DEFAULT_CONFIG,
  EXEC_OUTPUT_MAX_CHARS,
  FrameKind,
  INTERLEAVING_COMMANDS,
  MAX_BUFFERED_BYTES,
  MAX_BUFFERED_VIDEO_BYTES,
  PROTOCOL_VERSION,
  StreamDefaults,
  Timing,
  backoffDelayMs,
  diffState,
  emptyState,
  encodeMediaFrame,
  envelope,
  formatIssues,
  frameKindOf,
  isKnownCommand,
  mediaId,
  parseControllerMessage,
  lightChanged,
  roundLux,
  validateCommandParams,
  validateConfig,
  validateEnrollResponse,
  type CmdMessage,
  type CommandParams,
  type DeviceConfig,
  type DeviceState,
  type HelloMessage,
  type InputKey,
} from '@panelkeeper/protocol';
import {
  CommandError,
  type AgentContext,
  type AgentDriver,
  type AgentIdentity,
  type CaptureOptions,
  type MediaSource,
} from './driver.ts';
import { BrightnessFollower } from './brightness.ts';
import { FrameGate } from './h264.ts';

export interface Credentials {
  deviceId: string;
  deviceSecret: string;
  wsUrl: string;
  artifactPublicKey: string;
}

/** The protocol timings an agent goes by; the rest are the controller's. */
type AgentProtocolTiming = Pick<
  typeof Timing,
  | 'offlineAfterMs'
  | 'backoffInitialMs'
  | 'authFailedRetryMs'
  | 'protocolUnsupportedRetryMs'
  | 'statePatchDebounceMs'
  | 'fullStateIntervalMs'
  | 'touchThrottleMs'
  | 'streamKeepaliveTimeoutMs'
>;

export type AgentTiming = { [K in keyof AgentProtocolTiming]: number } & {
  /** Overrides `config.telemetryIntervalS` (the simulator and tests use short ones). */
  telemetryIntervalMs?: number;
  /** How often the brightness schedule and screen timeout are evaluated. */
  scheduleTickMs: number;
};

export interface AgentOptions {
  /** Controller base URL, e.g. https://panelkeeper.example. Used for enrollment. */
  controllerUrl: string;
  /** Name proposed at enrollment. */
  name: string;
  enrollmentToken?: string;
  credentials?: Credentials;
  /** Last config applied, to restore before the controller is reachable. */
  config?: { config: DeviceConfig; version: number };
  timing?: Partial<AgentTiming>;
  log?: (line: string) => void;
}

interface ActiveStream {
  source: MediaSource;
  lastKeepalive: number;
  stop: (() => void) | null;
  watchdog: NodeJS.Timeout;
}

/**
 * The protocol half of an agent (docs/02-protocol.md): enrollment, connection with backoff and
 * close-code handling, state with debounced patches, config, the command queue, media frames and
 * streams, plus the local schedules (brightness, screen timeout, telemetry).
 *
 * Events: `enrolled` (Credentials), `connected`, `accepted` (the controller let us in: its first
 * message arrived), `disconnected` (code, reason), `command`
 * (CmdMessage), `config` (DeviceConfig, version), `streamStopped` (streamId, why).
 */
/** A capture's or a stream's size, quality and camera, with the protocol's defaults. */
function captureOptions(p: Record<string, unknown>): CaptureOptions {
  return {
    maxWidth: (p.maxWidth as number | undefined) ?? StreamDefaults.maxWidth,
    quality: (p.quality as number | undefined) ?? StreamDefaults.quality,
    cameraId: p.cameraId as string | undefined,
  };
}

export class AgentCore extends EventEmitter {
  credentials: Credentials | undefined;
  config: DeviceConfig | null = null;
  configVersion: number | null = null;
  state: DeviceState;

  protected readonly opts: AgentOptions;
  protected readonly timing: AgentTiming;
  protected readonly driver: AgentDriver;
  private identity: AgentIdentity | null = null;
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private lastSent: DeviceState | null = null;
  private readonly brightness = new BrightnessFollower();
  /** Why the brightness couldn't be set, while that lasts: it is tried, but logged only once. */
  private brightnessTrouble: string | null = null;
  private lastInteraction = Date.now();
  private lastTouchEventAt = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly streams = new Map<string, ActiveStream>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private telemetryTimer: NodeJS.Timeout | null = null;
  private patchTimer: NodeJS.Timeout | null = null;
  private fullStateTimer: NodeJS.Timeout | null = null;
  /** Fires when the controller has gone quiet for too long: the connection is dead. */
  private silenceTimer: NodeJS.Timeout | null = null;
  private readonly logLines: string[] = [];
  readonly context: AgentContext;

  constructor(driver: AgentDriver, opts: AgentOptions) {
    super();
    this.driver = driver;
    this.opts = opts;
    this.credentials = opts.credentials;
    this.timing = { ...Timing, scheduleTickMs: 30_000, ...opts.timing };
    this.state = emptyState();
    const getConfig = () => this.config;
    const getState = () => this.state;
    this.context = {
      get config() {
        return getConfig();
      },
      get state() {
        return getState();
      },
      update: (fn) => this.update(fn),
      event: (name, data = {}) => this.send({ type: 'event', event: name, data }),
      touch: () => this.touch(),
      setPower: (on, why) => this.setPower(on, why),
      reconnect: (why) => {
        if (!this.connected) return;
        this.log(`${why}; connecting again to tell the controller`);
        this.ws!.close(1000, 'reconnecting');
      },
      log: (line) => this.log(line),
    };
  }

  get deviceId(): string | undefined {
    return this.credentials?.deviceId;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  get activeStreams(): string[] {
    return [...this.streams.keys()];
  }

  /** The last `lines` log lines (also served by `logs.tail`). */
  recentLog(lines = 200): string[] {
    return this.logLines.slice(-lines);
  }

  /** Enrolls if needed, restores the saved config, then connects and keeps reconnecting. */
  async start(): Promise<void> {
    this.stopped = false;
    this.identity = await this.driver.identity();
    await this.driver.start?.(this.context);
    if (this.opts.config)
      await this.applyConfig(this.opts.config.config, this.opts.config.version, false);
    await this.refreshTelemetry();
    await this.refreshLight();
    this.rescheduleTelemetry();
    this.every(
      this.timing.scheduleTickMs,
      () =>
        void this.scheduleTick().catch((err: unknown) =>
          this.log(`schedule tick failed: ${errorMessage(err)}`),
        ),
    );
    if (!this.credentials) await this.enroll();
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    this.stopAllStreams('stopping');
    this.clearConnectionTimers();
    this.ws?.close(1000, 'stopping');
    this.ws = null;
    await this.driver.stop?.();
  }

  /** Test hook: stop reading from the socket, so pings go unanswered (a hung device). */
  freeze(): void {
    this.ws?.pause();
  }

  /** The user touched the screen. */
  touch(): void {
    const now = Date.now();
    this.lastInteraction = now;
    this.update((s) => (s.lastInteractionAt = new Date(now).toISOString()));
    if (this.state.screen.on === false && this.config?.display.wakeOnTouch) {
      void this.setPower(true, 'touch').catch(() => undefined); // logged in setPower
    }
    if (now - this.lastTouchEventAt >= this.timing.touchThrottleMs) {
      this.lastTouchEventAt = now;
      this.send({ type: 'event', event: 'touch', data: {} });
    }
  }

  // ------------------------------------------------------------------ enrollment & connection

  async enroll(): Promise<Credentials> {
    const token = this.opts.enrollmentToken;
    if (!token) throw new Error(`${this.opts.name}: no credentials and no enrollment token`);
    const id = this.identity ?? (await this.driver.identity());
    const res = await fetch(new URL('/agent/enroll', this.opts.controllerUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentToken: token,
        platform: id.platform,
        hardware: id.hardware,
        agentVersion: id.agentVersion,
        name: this.opts.name,
      }),
    });
    const body: unknown = await res.json().catch(() => null);
    if (res.status !== 201) {
      const err = (body as { error?: { code?: string; message?: string } } | null)?.error;
      throw new Error(
        `${this.opts.name}: enrollment failed (${res.status} ${err?.code ?? ''} ${err?.message ?? ''})`.trim(),
      );
    }
    const parsed = validateEnrollResponse(body);
    if (!parsed.ok) {
      throw new Error(`${this.opts.name}: bad enrollment response: ${formatIssues(parsed.errors)}`);
    }
    this.credentials = parsed.value;
    this.log(`enrolled as ${parsed.value.deviceId}`);
    this.emit('enrolled', parsed.value);
    return parsed.value;
  }

  /**
   * Looks at the hardware first, however long that takes: once the socket is open, the controller
   * wants a hello within seconds and before anything else.
   */
  private connect(): void {
    void (async () => {
      try {
        this.identity = await this.driver.identity();
      } catch (err) {
        this.log(`reading the hardware: ${errorMessage(err)}`); // what we knew before will do
      }
      if (!this.ws) this.open();
    })();
  }

  private open(): void {
    if (this.stopped || !this.credentials) return;
    const { deviceId, deviceSecret, wsUrl } = this.credentials;
    const ws = new WebSocket(wsUrl, {
      headers: { authorization: `Bearer ${deviceId}:${deviceSecret}` },
      // An upgrade that never gets its answer would otherwise wait for good: no close comes.
      handshakeTimeout: this.timing.offlineAfterMs,
    });
    this.ws = ws;
    let accepted = false;
    // The controller pings every 20 s. Without that, a connection whose other end vanished
    // (a power cut, a changed route) would look alive until TCP gave up, many minutes later.
    const heard = () => {
      if (this.silenceTimer) clearTimeout(this.silenceTimer);
      this.silenceTimer = setTimeout(() => {
        if (this.ws !== ws) return;
        this.log(
          `no word from the controller for ${this.timing.offlineAfterMs / 1000}s; reconnecting`,
        );
        ws.terminate();
      }, this.timing.offlineAfterMs);
    };
    ws.on('ping', heard);

    ws.on('open', () => {
      if (this.ws !== ws) return;
      heard();
      this.log(`connected to ${wsUrl}`);
      this.sendHello();
      this.sendFullState();
      this.fullStateTimer = setInterval(
        () => this.sendFullState(),
        this.timing.fullStateIntervalMs,
      );
      this.emit('connected');
    });
    ws.on('message', (data, isBinary) => {
      heard();
      if (isBinary) return;
      const buf = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
      if (!accepted) {
        // Being connected proves nothing: a refused device is told so by closing the socket,
        // a busy controller with 1013, so the backoff only starts over once it has spoken.
        accepted = true;
        this.attempt = 0;
        this.emit('accepted');
      }
      this.onText(buf.toString('utf8'));
    });
    ws.on('error', (err) => this.log(`socket error: ${err.message}`));
    ws.on('close', (code, reasonBuf) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearConnectionTimers();
      this.stopAllStreams('disconnected');
      const reason = reasonBuf.toString();
      this.emit('disconnected', code, reason);
      if (this.stopped) return;
      this.onClosed(code, reason);
    });
  }

  private onClosed(code: number, reason: string): void {
    switch (code) {
      case CloseCode.AuthFailed:
        this.log(
          `device not registered (4003 ${reason}); retrying in ${this.timing.authFailedRetryMs / 1000}s`,
        );
        this.later(this.timing.authFailedRetryMs, () => this.connect());
        return;
      case CloseCode.Replaced:
        this.log('replaced by a newer connection (4009); not reconnecting');
        return;
      case CloseCode.ProtocolUnsupported:
        this.log(
          `update required (4010); retrying in ${this.timing.protocolUnsupportedRetryMs / 1000}s`,
        );
        this.later(this.timing.protocolUnsupportedRetryMs, () => this.connect());
        return;
      default: {
        const scale = this.timing.backoffInitialMs / Timing.backoffInitialMs;
        const delay = Math.round(backoffDelayMs(this.attempt++) * scale);
        this.log(`disconnected (${code}${reason ? ` ${reason}` : ''}); reconnecting in ${delay}ms`);
        this.later(delay, () => this.connect());
      }
    }
  }

  /**
   * Drops the connection and reconnects after `downtimeMs`, as if the device rebooted. Used by
   * the simulator; real agents exit and let systemd restart them.
   */
  protected bounce(downtimeMs: number, reason: string, reset: () => void): void {
    const ws = this.ws;
    this.ws = null;
    this.clearConnectionTimers();
    this.stopAllStreams(reason);
    ws?.close(1001, reason);
    this.emit('disconnected', 1001, reason);
    this.later(downtimeMs, () => {
      reset();
      this.state = emptyState();
      this.lastSent = null;
      this.brightness.reset();
      void (async () => {
        await this.refreshTelemetry();
        if (this.config) await this.applyConfig(this.config, this.configVersion ?? 0, false);
        this.connect();
      })();
    });
  }

  private clearConnectionTimers(): void {
    if (this.patchTimer) clearTimeout(this.patchTimer);
    if (this.fullStateTimer) clearInterval(this.fullStateTimer);
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.patchTimer = null;
    this.fullStateTimer = null;
    this.silenceTimer = null;
  }

  // ------------------------------------------------------------------ outgoing

  /** Whether the message went out: nothing is sent while the socket isn't open. */
  private send(msg: Record<string, unknown> & { type: string }): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ ...envelope(), ...msg }));
    return true;
  }

  private sendHello(): void {
    const id = this.identity!;
    const hello: Omit<HelloMessage, 'v' | 'ts'> = {
      type: 'hello',
      deviceId: this.credentials!.deviceId,
      agentVersion: id.agentVersion,
      protocol: PROTOCOL_VERSION,
      platform: id.platform,
      os: id.os,
      capabilities: id.capabilities,
      cameras: id.cameras,
      display: id.display,
    };
    this.send(hello);
  }

  private sendFullState(): void {
    if (this.patchTimer) clearTimeout(this.patchTimer);
    this.patchTimer = null;
    this.send({ type: 'state', state: this.state });
    this.lastSent = structuredClone(this.state);
  }

  /** Mutates state and schedules a debounced `state.patch`. */
  update(fn: (s: DeviceState) => void): void {
    fn(this.state);
    if (!this.connected || this.patchTimer) return;
    this.patchTimer = setTimeout(() => {
      this.patchTimer = null;
      if (!this.lastSent) return this.sendFullState();
      const patch = diffState(this.lastSent, this.state);
      if (!patch) return;
      this.send({ type: 'state.patch', state: patch });
      this.lastSent = structuredClone(this.state);
    }, this.timing.statePatchDebounceMs);
  }

  /** Sends one media frame; `false` if it was dropped because the socket is backed up. */
  private sendFrame(
    kind: FrameKind,
    id: string,
    picture: Buffer,
    capturedAt: number,
    maxBuffered: number = MAX_BUFFERED_BYTES,
  ): boolean {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > maxBuffered) return false; // latest frame wins: drop
    ws.send(encodeMediaFrame({ kind, id, capturedAt, payload: picture }), { binary: true });
    return true;
  }

  // ------------------------------------------------------------------ incoming

  private onText(raw: string): void {
    const parsed = parseControllerMessage(raw);
    if (!parsed.ok) {
      // A config with a value this agent doesn't know (from a newer controller) is answered with
      // config.applied ok:false and its paths, not dropped: the controller would wait forever.
      const config = unreadableConfig(raw);
      if (config) {
        this.enqueue(`config v${config.configVersion}`, () =>
          this.applyConfig(config.config, config.configVersion, true),
        );
        return;
      }
      this.log(`ignoring invalid message: ${formatIssues(parsed.errors)}`);
      return;
    }
    const msg = parsed.value;
    switch (msg.type) {
      case 'config':
        this.enqueue(`config v${msg.configVersion}`, () =>
          this.applyConfig(msg.config, msg.configVersion, true),
        );
        break;
      case 'cmd':
        this.emit('command', msg);
        // Run right away instead of after earlier commands (protocol §5, §7).
        if (INTERLEAVING_COMMANDS.has(msg.name)) void this.runCommand(msg);
        else this.enqueue(msg.name, () => this.runCommand(msg));
        break;
      case 'stream.keepalive': {
        const stream = this.streams.get(msg.streamId);
        if (stream) stream.lastKeepalive = Date.now();
        break;
      }
    }
  }

  /** Runs `fn` after the queued work; a failure is logged and doesn't stop what comes after. */
  private enqueue(what: string, fn: () => Promise<void>): void {
    this.queue = this.queue
      .then(fn)
      .catch((err: unknown) => this.log(`${what} failed: ${errorMessage(err)}`));
  }

  private async applyConfig(config: unknown, version: number, report: boolean): Promise<void> {
    const res = validateConfig(config);
    if (!res.ok) {
      this.log(`config v${version} rejected: ${formatIssues(res.errors)}`);
      if (report) {
        this.send({
          type: 'config.applied',
          configVersion: version,
          ok: false,
          errors: res.errors.map((e) => ({ path: e.path, message: e.message })),
        });
      }
      return;
    }
    const cfg = res.value;
    const previous = this.config;
    const errors: { path: string; message: string }[] = [];
    try {
      await this.driver.applyConfig?.(cfg, previous);
    } catch (err) {
      errors.push({ path: '', message: errorMessage(err) });
    }
    this.config = cfg;
    this.configVersion = version;
    this.update((s) => (s.configVersion = version));
    if (this.telemetryTimer && previous?.telemetryIntervalS !== cfg.telemetryIntervalS) {
      this.rescheduleTelemetry();
    }

    const attempt = async (path: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        errors.push({ path, message: errorMessage(err) });
      }
    };
    if (this.state.screen.brightness === null) this.brightness.reset();
    const brightness = this.brightness.configured(cfg, previous);
    if (brightness !== null) {
      await attempt('/display/brightness', () => this.setBrightness(brightness));
    }
    if (this.state.screen.on === null)
      await attempt('/display', () => this.setPower(true, 'config'));
    // Applying config ends any temporary `kiosk.loadUrl` override; same URL = no reload.
    if (this.state.kiosk.url !== cfg.kiosk.url) {
      await attempt('/kiosk/url', () => this.driver.navigate(cfg.kiosk.url));
    }

    this.log(`config v${version} ${errors.length ? 'applied with errors' : 'applied'}`);
    if (report) {
      this.send({
        type: 'config.applied',
        configVersion: version,
        ok: errors.length === 0,
        errors,
      });
      this.emit('config', cfg, version);
    }
  }

  private async setBrightness(value: number): Promise<void> {
    try {
      await this.driver.setBrightness(value);
    } catch (err) {
      this.brightness.failed();
      throw err;
    }
    this.brightnessTrouble = null;
    this.update((s) => (s.screen.brightness = value));
  }

  private async setPower(on: boolean, why: string): Promise<void> {
    try {
      await this.driver.setPower(on);
      this.update((s) => (s.screen.on = on));
      if (on) this.lastInteraction = Date.now();
    } catch (err) {
      this.log(`screen ${on ? 'on' : 'off'} (${why}) failed: ${errorMessage(err)}`);
      throw err;
    }
  }

  private async runCommand(cmd: CmdMessage): Promise<void> {
    let after: (() => Promise<void>) | undefined;
    try {
      const check = validateCommandParams(cmd.name, cmd.params);
      if (!check.ok) throw new CommandError(check.code, check.message);
      const capability = isKnownCommand(cmd.name) ? Commands[cmd.name].capability : null;
      if (capability && !this.identity?.capabilities.includes(capability)) {
        throw new CommandError('not_supported', `${capability} not available on this device`);
      }
      const { data, afterResult } = await this.execute(cmd);
      after = afterResult;
      this.send({ type: 'result', id: cmd.id, ok: true, data });
    } catch (err) {
      const error =
        err instanceof CommandError
          ? { code: err.code, message: err.message }
          : { code: 'failed' as const, message: errorMessage(err) };
      this.send({ type: 'result', id: cmd.id, ok: false, error });
    }
    if (after) {
      // Give the result a moment to leave before rebooting or restarting.
      await new Promise((r) => setTimeout(r, 100));
      await after().catch((err: unknown) => this.log(`${cmd.name} failed: ${errorMessage(err)}`));
    }
  }

  private async execute(
    cmd: CmdMessage,
  ): Promise<{ data: Record<string, unknown>; afterResult?: () => Promise<void> }> {
    const p = cmd.params;
    const d = this.driver;
    switch (cmd.name) {
      case 'display.setBrightness': {
        const value = p.value as number;
        await this.setBrightness(value);
        this.brightness.byHand(value, this.config);
        return { data: { value } };
      }
      case 'display.setPower': {
        const on = p.on as boolean;
        await this.setPower(on, 'command');
        return { data: { on } };
      }
      case 'kiosk.loadUrl': {
        const url = p.url as string;
        await d.navigate(url);
        return { data: { url } };
      }
      case 'kiosk.reload':
        await d.reload(p.hard === true);
        return { data: {} };
      case 'kiosk.clearCache':
        await d.clearCache();
        return { data: {} };
      case 'kiosk.maintenance': {
        if (!d.maintenance) throw new CommandError('not_supported', 'no maintenance mode');
        return { data: { until: await d.maintenance(p.minutes as number) } };
      }
      case 'input.touch':
        if (!d.touch) throw new CommandError('not_supported', 'no remote touch');
        await d.touch(p.action as 'down' | 'move' | 'up', p.x as number, p.y as number);
        return { data: {} };
      case 'input.key':
        if (!d.key) throw new CommandError('not_supported', 'no remote keys');
        await d.key(p as { key: InputKey } | { text: string });
        return { data: {} };
      case 'screen.capture':
      case 'camera.snapshot': {
        const source: MediaSource = cmd.name === 'screen.capture' ? 'screen' : 'camera';
        const jpeg = await d.capture(source, captureOptions(p));
        const id = mediaId();
        const kind = frameKindOf(source);
        if (!this.sendFrame(kind, id, jpeg, Date.now())) {
          throw new CommandError('busy', 'socket congested, frame dropped');
        }
        return { data: { mediaId: id } };
      }
      case 'screen.stream.start':
      case 'camera.stream.start':
        await this.startStream(cmd.name === 'screen.stream.start' ? 'screen' : 'camera', p);
        return { data: { streamId: p.streamId } };
      case 'screen.stream.stop':
      case 'camera.stream.stop':
        this.stopStream(p.streamId as string, 'stopped by controller');
        return { data: {} };
      case 'device.reboot':
        return { data: {}, afterResult: () => d.reboot() };
      case 'agent.restart':
        return { data: {}, afterResult: () => d.restartAgent() };
      case 'agent.update': {
        if (!d.update) throw new CommandError('not_supported', 'updates not supported');
        const params = p as CommandParams<'agent.update'>;
        this.send({ type: 'event', event: 'agent.updating', data: { version: params.version } });
        await d.update(params);
        return { data: { version: params.version } };
      }
      case 'logs.tail':
        return { data: { lines: this.recentLog(p.lines as number) } };
      case 'system.exec': {
        if (!d.exec) throw new CommandError('not_supported', 'system.exec not supported');
        if (!this.config?.linux.execAllowed) {
          throw new CommandError('forbidden', 'linux.execAllowed is false');
        }
        const res = await d.exec(
          p.cmd as string[],
          p.timeoutMs as number,
          this.config.linux.execAsRoot,
        );
        const cap = (s: string) => s.slice(-EXEC_OUTPUT_MAX_CHARS);
        return {
          data: { exitCode: res.exitCode, stdout: cap(res.stdout), stderr: cap(res.stderr) },
        };
      }
      default:
        throw new CommandError('not_supported', `unknown command ${cmd.name}`);
    }
  }

  // ------------------------------------------------------------------ streams

  private async startStream(source: MediaSource, p: Record<string, unknown>): Promise<void> {
    const streamId = p.streamId as string;
    const codec = (p.codec as 'jpeg' | 'h264' | undefined) ?? 'jpeg';
    if (codec === 'h264' && !this.identity?.capabilities.includes('camera.h264'))
      throw new CommandError('not_supported', 'camera.h264 not available on this device');
    const existing = this.streams.get(streamId);
    if (existing) {
      existing.lastKeepalive = Date.now();
      return;
    }
    const kind = frameKindOf(source);
    const stream: ActiveStream = {
      source,
      lastKeepalive: Date.now(),
      stop: null,
      watchdog: setInterval(() => {
        if (Date.now() - stream.lastKeepalive > this.timing.streamKeepaliveTimeoutMs) {
          this.stopStream(streamId, 'keepalive timeout');
        }
      }, 1000),
    };
    this.streams.set(streamId, stream);
    const gate = new FrameGate(codec);
    const maxBuffered = codec === 'h264' ? MAX_BUFFERED_VIDEO_BYTES : MAX_BUFFERED_BYTES;
    try {
      const stop = await this.driver.openStream(
        source,
        {
          fps: p.fps as number,
          codec,
          ...captureOptions(p),
        },
        (data, capturedAt) =>
          gate.offer(data, () => this.sendFrame(kind, streamId, data, capturedAt, maxBuffered)),
        (why) => this.stopStream(streamId, why),
      );
      if (this.streams.get(streamId) === stream) stream.stop = stop;
      else stop(); // stopped while starting
    } catch (err) {
      clearInterval(stream.watchdog);
      this.streams.delete(streamId);
      throw err;
    }
    this.log(`stream ${streamId} started (${source}, ${codec}, ${String(p.fps)} fps)`);
  }

  private stopStream(streamId: string, why: string): void {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    clearInterval(stream.watchdog);
    this.streams.delete(streamId);
    try {
      stream.stop?.();
    } catch (err) {
      this.log(`stopping stream ${streamId}: ${errorMessage(err)}`);
    }
    this.log(`stream ${streamId} stopped (${why})`);
    this.emit('streamStopped', streamId, why);
  }

  private stopAllStreams(why: string): void {
    for (const id of [...this.streams.keys()]) this.stopStream(id, why);
  }

  // ------------------------------------------------------------------ local schedules

  private async refreshTelemetry(): Promise<void> {
    try {
      const t = await this.driver.telemetry();
      this.update((s) => {
        if (t.battery) s.battery = t.battery;
        if (t.network) s.network = t.network;
        if (t.system) s.system = t.system;
      });
    } catch (err) {
      this.log(`telemetry failed: ${errorMessage(err)}`);
    }
  }

  private async refreshLight(): Promise<void> {
    const lux = (await this.driver.light?.()) ?? null;
    this.brightness.light(lux);
    const light = lux === null ? null : roundLux(lux);
    if (lightChanged(this.state.screen.lightLux, light)) {
      this.update((s) => (s.screen.lightLux = light));
    }
  }

  private rescheduleTelemetry(): void {
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    const ms =
      this.timing.telemetryIntervalMs ?? (this.config ?? DEFAULT_CONFIG).telemetryIntervalS * 1000;
    this.telemetryTimer = setInterval(() => void this.refreshTelemetry(), ms);
  }

  /** Light reading, brightness and screen timeout; runs every `scheduleTickMs`. */
  private async scheduleTick(): Promise<void> {
    await this.refreshLight();
    const cfg = this.config;
    if (!cfg) return;
    const brightness = this.brightness.tick(cfg);
    if (brightness !== null) {
      await this.setBrightness(brightness).catch((err: unknown) => {
        const trouble = errorMessage(err);
        if (trouble !== this.brightnessTrouble) this.log(`scheduled brightness failed: ${trouble}`);
        this.brightnessTrouble = trouble;
      });
    }
    const timeout = cfg.display.screenTimeoutS;
    if (timeout > 0 && this.state.screen.on && Date.now() - this.lastInteraction > timeout * 1000) {
      await this.setPower(false, 'screen timeout').catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ helpers

  protected later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  protected every(ms: number, fn: () => void): void {
    const t = setInterval(fn, ms);
    this.timers.add(t);
  }

  log(line: string): void {
    const entry = `${new Date().toISOString()} ${line}`;
    this.logLines.push(entry);
    if (this.logLines.length > 1000) this.logLines.shift();
    this.opts.log?.(line);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A `config` message whose config didn't validate, if that is what `raw` is. */
function unreadableConfig(raw: string): { config: unknown; configVersion: number } | null {
  try {
    const m = JSON.parse(raw) as { type?: unknown; configVersion?: unknown; config?: unknown };
    if (m.type !== 'config' || !Number.isInteger(m.configVersion) || !('config' in m)) return null;
    return { config: m.config, configVersion: m.configVersion as number };
  } catch {
    return null;
  }
}
