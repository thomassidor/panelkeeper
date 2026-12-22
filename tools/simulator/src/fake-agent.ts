import { hostname } from 'node:os';
import type { Capability, Platform } from '@panelkeeper/protocol';
import {
  AgentCore,
  CommandError,
  type AgentDriver,
  type AgentIdentity,
  type AgentTiming,
  type CaptureOptions,
  type Credentials,
  type ExecResult,
  type MediaSource,
  type StreamOptions,
} from '@panelkeeper/agent-core';
import { drawTestPattern } from './draw.ts';
import { h264Encoder } from './h264.ts';
import { ScreenPicture } from './picture.ts';
import { fitWidth } from './test-pattern.ts';

export type { Credentials } from '@panelkeeper/agent-core';

export const SIM_AGENT_VERSION = '0.2.0-sim';

export type SimTiming = AgentTiming & {
  /** How long a simulated reboot keeps the device offline. */
  rebootDowntimeMs: number;
};

export interface FakeAgentOptions {
  /** Controller base URL, e.g. http://localhost:8470. Used for enrollment. */
  controllerUrl: string;
  name: string;
  /** Distinguishes devices in the test pattern and seeds randomness. */
  index: number;
  platform?: Platform;
  enrollmentToken?: string;
  credentials?: Credentials;
  agentVersion?: string;
  display?: { width: number; height: number };
  camera?: boolean;
  /** The cameras it reports; one by default. */
  cameras?: AgentIdentity['cameras'];
  /** A JPEG the screen shows instead of the test pattern (`demoPicture` has the demo's). */
  screenPicture?: Buffer;
  /** Encodes video itself, with ffmpeg, as a tablet does in hardware. */
  h264?: boolean;
  /** The light sensor's reading in lux; without it, the tablet has none. */
  light?: () => number;
  /** Simulated touch every N seconds (±50 %). 0 disables. */
  touchIntervalS?: number;
  /** Changes the capabilities it reports. */
  capabilities?: (all: string[]) => string[];
  /** Override protocol timings (tests use short ones). */
  timing?: Partial<SimTiming>;
  log?: (line: string) => void;
}

/**
 * A fake agent: the real agent core (`@panelkeeper/agent-core`) driving simulated hardware that
 * renders test-pattern JPEGs (or a picture of a dashboard on the screen).
 */
export class FakeAgent extends AgentCore {
  readonly name: string;
  readonly platform: Platform;
  private readonly sim: SimDriver;
  private readonly touchIntervalS: number;

  constructor(opts: FakeAgentOptions) {
    const sim = new SimDriver(opts);
    const { rebootDowntimeMs, ...agentTiming } = opts.timing ?? {};
    const timing: Partial<AgentTiming> = { telemetryIntervalMs: 30_000, ...agentTiming };
    super(sim, {
      controllerUrl: opts.controllerUrl,
      name: opts.name,
      enrollmentToken: opts.enrollmentToken,
      credentials: opts.credentials,
      timing,
      log: opts.log ? (line) => opts.log?.(`[${opts.name}] ${line}`) : undefined,
    });
    this.name = opts.name;
    this.platform = sim.platform;
    this.sim = sim;
    this.touchIntervalS = opts.touchIntervalS ?? 0;
    sim.attach(this, rebootDowntimeMs ?? 3_000);
  }

  get agentVersion(): string {
    return this.sim.agentVersion;
  }

  get capabilities(): string[] {
    return this.sim.capabilities();
  }

  /** Every `input.touch` and `input.key` received, in order. */
  get inputs(): { name: string; params: unknown }[] {
    return this.sim.inputs;
  }

  override async start(): Promise<void> {
    await super.start();
    if (this.touchIntervalS) this.scheduleTouch();
  }

  /** Test hook: the next `agent.update` is answered with an error. */
  failNextUpdate(error: string): void {
    this.sim.nextUpdate = { fail: error };
  }

  /** Test hook: the next `agent.update` restarts, then goes back to the old version. */
  rollBackNextUpdate(error: string): void {
    this.sim.nextUpdate = { rollBack: error };
  }

  /** Test hook: `agent.update` is answered, but then nothing happens. */
  ignoreUpdates(): void {
    this.sim.nextUpdate = 'ignore';
  }

  /** Called by the simulated driver for reboots, restarts and updates. */
  simulateRestart(downtimeMs: number, reason: string): void {
    this.bounce(downtimeMs, reason, () => this.sim.reset());
  }

  private scheduleTouch(): void {
    const base = this.touchIntervalS * 1000;
    this.later(base * (0.5 + Math.random()), () => {
      if (this.connected) this.touch();
      this.scheduleTouch();
    });
  }
}

class SimDriver implements AgentDriver {
  readonly platform: Platform;
  agentVersion: string;
  private readonly opts: FakeAgentOptions;
  private readonly display: { width: number; height: number };
  private readonly picture: ScreenPicture | null;
  private agent!: FakeAgent;
  private rebootDowntimeMs = 3_000;
  private startedAt = Date.now();
  private battery: { level: number; charging: boolean; temperatureC: number };
  private readonly rnd: () => number;
  nextUpdate: { fail: string } | { rollBack: string } | 'ignore' | null = null;
  private updateFailed: { version: string; error: string } | null = null;

  constructor(opts: FakeAgentOptions) {
    this.opts = opts;
    this.platform = opts.platform ?? 'linux';
    this.agentVersion = opts.agentVersion ?? SIM_AGENT_VERSION;
    this.display = opts.display ?? { width: 1280, height: 800 };
    this.picture = opts.screenPicture ? new ScreenPicture(opts.screenPicture) : null;
    this.rnd = pseudoRandom(opts.index);
    this.battery = {
      level: 40 + Math.floor(this.rnd() * 55),
      charging: this.rnd() > 0.3,
      temperatureC: 28 + Math.round(this.rnd() * 60) / 10,
    };
  }

  attach(agent: FakeAgent, rebootDowntimeMs: number): void {
    this.agent = agent;
    this.rebootDowntimeMs = rebootDowntimeMs;
    agent.on('accepted', () => {
      if (!this.updateFailed) return;
      agent.context.event('agent.updateFailed', this.updateFailed);
      this.updateFailed = null;
    });
  }

  reset(): void {
    this.startedAt = Date.now();
  }

  capabilities(): string[] {
    const caps: Capability[] = [
      'display.brightness',
      'display.sun',
      'display.power',
      'kiosk',
      'screen.capture',
      'screen.stream',
    ];
    if (this.opts.light) caps.push('display.light');
    if (this.opts.camera !== false) caps.push('camera');
    if (this.opts.camera !== false && this.opts.h264) caps.push('camera.h264');
    caps.push('device.reboot', 'agent.update', 'input');
    if (this.platform === 'linux') caps.push('system.exec');
    if (this.platform === 'android') caps.push('kiosk.maintenance');
    return this.opts.capabilities?.(caps) ?? caps;
  }

  private get cameras(): AgentIdentity['cameras'] {
    if (this.opts.camera === false) return [];
    return this.opts.cameras ?? [{ id: 'front', label: 'Simulated camera', maxWidth: 1280 }];
  }

  identity(): AgentIdentity {
    return {
      platform: this.platform,
      agentVersion: this.agentVersion,
      os: this.platform === 'linux' ? 'Simulated Ubuntu 24.04' : 'Simulated Android 16',
      capabilities: this.capabilities(),
      cameras: this.cameras,
      display: this.display,
      hardware: {
        manufacturer: 'Panelkeeper',
        model: `Simulator (${hostname()})`,
        serial: `SIM-${this.opts.index}`,
      },
    };
  }

  telemetry() {
    const b = this.battery;
    if (this.agent.state.battery.level !== null) {
      b.level = Math.max(0, Math.min(100, b.level + (b.charging ? 1 : -1)));
      if (b.level >= 95) b.charging = false;
      if (b.level <= 20) b.charging = true;
    }
    return Promise.resolve({
      battery: {
        level: b.level,
        charging: b.charging,
        health: 'good',
        temperatureC: b.temperatureC,
      },
      network: {
        ip: `192.0.2.${100 + this.opts.index}`,
        ssid: 'Example-Panels',
        rssiDbm: -45 - Math.floor(this.rnd() * 30),
      },
      system: {
        uptimeS: Math.round((Date.now() - this.startedAt) / 1000),
        cpuTempC: 38 + Math.round(Math.random() * 80) / 10,
        memFreeMb: 800 + Math.round(Math.random() * 200),
        storageFreeMb: 20_000,
      },
    });
  }

  light(): Promise<number | null> {
    return Promise.resolve(this.opts.light?.() ?? null);
  }

  setBrightness(): Promise<void> {
    return Promise.resolve();
  }

  setPower(): Promise<void> {
    return Promise.resolve();
  }

  navigate(url: string): Promise<void> {
    let title: string;
    try {
      title = new URL(url).hostname || url;
    } catch {
      title = url;
    }
    this.agent.update((s) => (s.kiosk = { url, title, loaded: true, lastError: null }));
    this.agent.context.event('kiosk.loaded', { url, title });
    return Promise.resolve();
  }

  reload(): Promise<void> {
    const url = this.agent.state.kiosk.url;
    return url ? this.navigate(url) : Promise.resolve();
  }

  clearCache(): Promise<void> {
    return Promise.resolve();
  }

  maintenance(minutes: number): Promise<string> {
    return Promise.resolve(new Date(Date.now() + minutes * 60_000).toISOString());
  }

  capture(source: MediaSource, opts: CaptureOptions): Promise<Buffer> {
    return this.render(source, opts);
  }

  openStream(
    source: MediaSource,
    opts: StreamOptions,
    onFrame: (data: Buffer, capturedAt: number) => void,
    onEnd: (why: string) => void,
  ): Promise<() => void> {
    if (source === 'camera') this.cameraIndex(opts.cameraId); // rejects unknown cameras
    if (opts.codec === 'h264') {
      if (!this.opts.h264) throw new CommandError('failed', 'the encoder is broken');
      const encoder = h264Encoder((data) => onFrame(data, Date.now()), onEnd);
      const stop = this.film(source, opts, (jpeg) => encoder.push(jpeg), onEnd);
      return Promise.resolve(() => {
        stop();
        encoder.close();
      });
    }
    return Promise.resolve(this.film(source, opts, onFrame, onEnd));
  }

  /** Takes `fps` pictures a second, or as many as this computer can draw. */
  private film(
    source: MediaSource,
    opts: StreamOptions,
    onPicture: (jpeg: Buffer, capturedAt: number) => void,
    onEnd: (why: string) => void,
  ): () => void {
    let stopped = false;
    let drawing = false;
    const stop = () => {
      stopped = true;
      clearInterval(timer);
    };
    const timer = setInterval(
      () => {
        if (drawing) return;
        drawing = true;
        const capturedAt = Date.now();
        this.render(source, opts).then(
          (jpeg) => {
            drawing = false;
            if (!stopped) onPicture(jpeg, capturedAt);
          },
          (err: unknown) => {
            if (stopped) return;
            stop();
            onEnd(`drawing: ${String(err)}`);
          },
        );
      },
      Math.round(1000 / opts.fps),
    );
    return stop;
  }

  readonly inputs: { name: string; params: unknown }[] = [];

  touch(action: 'down' | 'move' | 'up', x: number, y: number): Promise<void> {
    this.inputs.push({ name: 'input.touch', params: { action, x, y } });
    return Promise.resolve();
  }

  key(input: { key: string } | { text: string }): Promise<void> {
    this.inputs.push({ name: 'input.key', params: input });
    return Promise.resolve();
  }

  exec(argv: string[]): Promise<ExecResult> {
    return Promise.resolve({ exitCode: 0, stdout: `simulated: ${argv.join(' ')}\n`, stderr: '' });
  }

  reboot(): Promise<void> {
    this.agent.simulateRestart(this.rebootDowntimeMs, 'rebooting');
    return Promise.resolve();
  }

  restartAgent(): Promise<void> {
    this.agent.simulateRestart(200, 'restarting');
    return Promise.resolve();
  }

  async update(params: { version: string }): Promise<void> {
    await new Promise((r) => setTimeout(r, 200)); // "download and verify"
    const next = this.nextUpdate;
    if (next === 'ignore') return;
    this.nextUpdate = null;
    if (next && 'fail' in next) throw new CommandError('failed', next.fail);
    setTimeout(() => {
      if (next) this.updateFailed = { version: params.version, error: next.rollBack };
      else this.agentVersion = params.version;
      this.agent.simulateRestart(200, 'updating');
    }, 100);
  }

  private cameraIndex(id: string | undefined): number {
    const i = id ? this.cameras.findIndex((c) => c.id === id) : 0;
    if (i < 0) throw new CommandError('invalid_params', `no camera ${id}`);
    return i;
  }

  private async render(source: MediaSource, opts: CaptureOptions): Promise<Buffer> {
    const { width, height } = fitWidth(this.display.width, this.display.height, opts.maxWidth);
    const camera = source === 'camera' ? this.cameraIndex(opts.cameraId) : null;
    const s = this.agent.state;
    if (camera === null && this.picture) {
      return this.picture.render({ width, height, quality: opts.quality, screenOn: s.screen.on });
    }
    return drawTestPattern({
      kind: source,
      width,
      height,
      quality: opts.quality,
      label: this.opts.name,
      detail: camera === null ? (s.kiosk.url ?? undefined) : this.cameras[camera]?.label,
      brightness: s.screen.brightness,
      screenOn: s.screen.on,
      seed: this.opts.index + (camera ?? 0) * 3, // each camera has its own tint
    });
  }
}

/** Small deterministic PRNG so each simulated device gets stable "hardware" values. */
function pseudoRandom(seed: number): () => number {
  let x = (seed + 1) * 2654435761;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 10_000) / 10_000;
  };
}
