import { readFile } from 'node:fs/promises';
import { arch, release } from 'node:os';
import {
  CommandError,
  type AgentContext,
  type AgentDriver,
  type AgentIdentity,
  type CaptureOptions,
  type MediaSource,
  type StreamOptions,
} from '@panelkeeper/agent-core';
import {
  cameraRotation,
  type Capability,
  type DeviceConfig,
  type InputKey,
} from '@panelkeeper/protocol';
import {
  SharedCamera,
  cameraInputs,
  findCameras,
  snapshot,
  stream,
  type Camera,
} from './camera.ts';
import { TabletDetection, type DetectionOptions } from './detection.ts';
import { Display, findBacklight } from './display.ts';
import { findEncoder, type Encoder } from './encoder.ts';
import { runCommand } from './exec.ts';
import { Kiosk } from './kiosk.ts';
import { LightSensor } from './light.ts';
import type { Paths } from './paths.ts';
import { readAttr } from './sysfs.ts';
import { reboot, restartKiosk, writeKioskEnv } from './system.ts';
import {
  applyChargeLimit,
  batteryWear,
  findBattery,
  readBattery,
  readCpuTemp,
  readMemFreeMb,
  readNetwork,
  readStorageFreeMb,
  readUptimeS,
} from './telemetry.ts';
import { TouchReader, findTouchscreens } from './touch.ts';
import type { UpdateClient, UpdateParams } from './update.ts';

export interface LinuxDriverOptions {
  paths: Paths;
  agentVersion: string;
  /** DevTools endpoint of the kiosk browser. */
  cdpEndpoint?: string;
  /** What the kiosk shows until config arrives (the local status page). */
  initialUrl: string;
  /** How this tablet updates itself. */
  updates?: UpdateClient;
  /** Replaced in tests; the real ones call systemctl. */
  system?: {
    reboot(): Promise<void>;
    restartAgent(): Promise<void>;
    restartKiosk(): Promise<void>;
  };
  /** Display size for `hello` if the browser can't tell yet. */
  fallbackDisplay?: { width: number; height: number };
  /** Replaced in tests, which have neither cameras nor a video encoder. */
  video?: { inputs: (device: string) => string[][]; encoder: Encoder | null };
  /** Replaced in tests with a stand-in for the model. */
  detection?: DetectionOptions;
}

/** The Linux hardware behind the agent core: backlight, kiosk browser, camera, sysfs telemetry. */
export class LinuxDriver implements AgentDriver {
  kiosk!: Kiosk;
  private readonly opts: LinuxDriverOptions;
  private display = new Display(null);
  private batteryDir: string | null = null;
  private lightSensor: LightSensor | null = null;
  /** The charge limit last set, so a failed attempt is tried again with the next config. */
  private chargeLimit: number | null = null;
  private cameras: Camera[] = [];
  private readonly shared = new Map<string, SharedCamera>();
  private encoder: Encoder | null = null;
  private encoderStatus = '';
  /** By device path. */
  private readonly touchReaders = new Map<string, TouchReader>();
  /** Why a touchscreen can't be read, by device path, so that it is logged only once. */
  private readonly touchTrouble = new Map<string, string>();
  private stopped = false;
  private ctx!: AgentContext;
  private os = 'Linux';
  private screenSize: { width: number; height: number } | null = null;
  private detection: TabletDetection | null = null;

  constructor(opts: LinuxDriverOptions) {
    this.opts = opts;
  }

  async start(ctx: AgentContext): Promise<void> {
    this.ctx = ctx;
    this.stopped = false;
    const { sys, proc } = this.opts.paths;
    this.display = new Display(await findBacklight(sys));
    this.batteryDir = await findBattery(sys);
    await this.lookForCameras();
    this.detection = new TabletDetection(
      ctx,
      (id) => this.shared.get(id) ?? null,
      this.opts.detection,
    );
    this.lightSensor = new LightSensor(sys);
    await this.lightSensor.read();
    this.os = await osName(proc);
    ctx.log(
      `hardware: backlight ${this.display.backlight?.name ?? 'none'}, battery ${this.batteryDir ? 'yes' : 'none'}, ` +
        `cameras ${this.cameras.map((c) => c.label).join(', ') || 'none'}, ` +
        `light sensor ${this.lightSensor.name ?? 'none'}`,
    );
    await this.readTouchscreens();
    this.kiosk = new Kiosk(ctx, {
      endpoint: this.opts.cdpEndpoint,
      initialUrl: this.opts.initialUrl,
    });
    this.kiosk.start();
  }

  stop(): void {
    this.stopped = true;
    this.detection?.stop();
    this.kiosk?.stop();
    for (const r of this.touchReaders.values()) r.stop();
    this.touchReaders.clear();
  }

  // Hardware can turn up after the agent started: its driver loads late, or it is on USB. So each
  // status report, once a minute, looks again (Decision 38).

  /** Takes the cameras there are now as the ones to report. */
  private async lookForCameras(): Promise<void> {
    const { sys, dev } = this.opts.paths;
    this.cameras = await findCameras(sys, dev);
    const inputs = this.opts.video?.inputs ?? cameraInputs;
    for (const { id, device } of this.cameras) {
      if (this.shared.has(id)) continue; // someone may be watching it
      this.shared.set(id, new SharedCamera(id, inputs(device), (line) => this.ctx.log(line)));
    }
  }

  /** Reports a camera that wasn't there at the last connect. One that went away can wait. */
  private async reportNewCameras(): Promise<void> {
    const now = await findCameras(this.opts.paths.sys, this.opts.paths.dev);
    const added = now.filter((c) => !this.cameras.some((known) => known.id === c.id));
    if (added.length) this.ctx.reconnect(`new camera: ${added.map((c) => c.label).join(', ')}`);
  }

  private async lookForBattery(): Promise<void> {
    if (this.batteryDir && (await readAttr(this.batteryDir, 'type')) !== null) return;
    const before = this.batteryDir;
    this.batteryDir = await findBattery(this.opts.paths.sys);
    if (!this.batteryDir || this.batteryDir === before) return;
    this.ctx.log('found the battery');
    this.chargeLimit = null; // set again on this one
    if (this.ctx.config) await this.limitCharge(this.ctx.config);
  }

  /** Reads every touchscreen that isn't being read: a new one, or one whose reader stopped. */
  private async readTouchscreens(): Promise<void> {
    const { proc, dev } = this.opts.paths;
    for (const { name, event, path } of await findTouchscreens(proc, dev)) {
      if (this.stopped || this.touchReaders.has(path)) continue;
      const reader = new TouchReader(
        path,
        () => this.ctx.touch(),
        (why) => {
          this.ctx.log(`touch reader stopped: ${why}`);
          this.touchReaders.delete(path);
        },
      );
      this.touchReaders.set(path, reader);
      try {
        await reader.start();
        this.touchTrouble.delete(path);
        this.ctx.log(`touchscreen: ${name} (${event})`);
        if (this.stopped) reader.stop();
      } catch (err) {
        this.touchReaders.delete(path);
        const trouble = String(err);
        if (this.touchTrouble.get(path) !== trouble)
          this.ctx.log(`touchscreen ${name}: ${trouble}`);
        this.touchTrouble.set(path, trouble);
      }
    }
  }

  async identity(): Promise<AgentIdentity> {
    if (this.ctx) await this.lookForCameras(); // the first time is before `start`
    const caps: Capability[] = [
      'display.power',
      'kiosk',
      'screen.capture',
      'screen.stream',
      'device.reboot',
      'system.exec',
      'input',
    ];
    if (this.display.backlight) {
      caps.unshift('display.brightness', 'display.sun');
      if (this.lightSensor?.name) caps.push('display.light');
    }
    if (this.cameras.length) {
      caps.push('camera');
      if (await this.canEncode()) caps.push('camera.h264');
      if (await this.detection?.available()) caps.push('camera.detect');
    }
    if (await this.opts.updates?.available()) caps.push('agent.update');
    if (this.kiosk?.connected && !this.screenSize) {
      this.screenSize = await this.kiosk.cdp
        .send<{ result: { value: { width: number; height: number } } }>('Runtime.evaluate', {
          expression:
            '({ width: screen.width * devicePixelRatio, height: screen.height * devicePixelRatio })',
          returnByValue: true,
        })
        // Not whole at a zoom like 1.1, and the controller refuses a hello with such a size.
        .then(({ result: { value } }) => ({
          width: Math.round(value.width),
          height: Math.round(value.height),
        }))
        .catch(() => null);
    }
    const { sys } = this.opts.paths;
    return {
      platform: 'linux',
      agentVersion: this.opts.agentVersion,
      os: this.os,
      capabilities: caps,
      cameras: this.cameras.map((c) => ({ id: c.id, label: c.label, maxWidth: 1280 })),
      display: this.screenSize ?? this.opts.fallbackDisplay ?? null,
      hardware: {
        manufacturer: await readAttr(sys, 'class/dmi/id/sys_vendor'),
        model: await readAttr(sys, 'class/dmi/id/product_name'),
        serial: await readAttr(sys, 'class/dmi/id/product_serial'), // root-only; null otherwise
      },
    };
  }

  light(): Promise<number | null> {
    return this.lightSensor?.read() ?? Promise.resolve(null);
  }

  async telemetry() {
    const { sys, proc, state } = this.opts.paths;
    for (const look of [
      () => this.lookForBattery(),
      () => this.readTouchscreens(),
      () => this.reportNewCameras(),
    ])
      await look().catch((err: unknown) => this.ctx.log(`looking for hardware: ${String(err)}`));
    const battery = await readBattery(this.batteryDir);
    if (!battery.health && this.batteryDir) {
      const wear = await batteryWear(this.batteryDir);
      if (wear) battery.health = `${wear} of design capacity`;
    }
    return {
      battery,
      network: await readNetwork(),
      system: {
        uptimeS: await readUptimeS(proc),
        cpuTempC: await readCpuTemp(sys),
        memFreeMb: await readMemFreeMb(proc),
        storageFreeMb: await readStorageFreeMb(state),
      },
    };
  }

  /**
   * Each part is tried even when one before it failed, and the charge limit is compared with the
   * one last set, not the last config's: a failure is tried again with the next config.
   */
  async applyConfig(cfg: DeviceConfig, previous: DeviceConfig | null): Promise<void> {
    const failed: string[] = [];
    const step = async (what: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        failed.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    await step('kiosk', () =>
      this.kiosk.configure({
        reloadOnErrorS: cfg.kiosk.reloadOnErrorS,
        userAgentSuffix: cfg.kiosk.userAgentSuffix,
      }),
    );
    await step('charge limit', () => this.limitCharge(cfg));
    await step('rotation and zoom', async () => {
      const kioskChanged = await writeKioskEnv(this.opts.paths.state, {
        rotation: cfg.linux.rotation,
        zoom: cfg.kiosk.zoom,
      });
      if (kioskChanged && previous) {
        this.ctx.log('rotation or zoom changed; restarting the kiosk browser');
        this.screenSize = null;
        await (this.opts.system?.restartKiosk ?? restartKiosk)();
      }
    });
    await step('person detection', async () => this.detection?.apply(cfg));
    if (failed.length) throw new Error(failed.join('; '));
  }

  private async limitCharge({ linux: { chargeLimit } }: DeviceConfig): Promise<void> {
    if (this.chargeLimit === chargeLimit) return;
    if (await applyChargeLimit(this.batteryDir, chargeLimit))
      this.ctx.log(`battery charge limit set to ${chargeLimit}%`);
    this.chargeLimit = chargeLimit;
  }

  setBrightness(value: number): Promise<void> {
    return this.display.setBrightness(value);
  }

  async setPower(on: boolean): Promise<void> {
    const mode = this.ctx.config?.display.offMode ?? 'black';
    await this.display.setPower(on, mode);
    await this.kiosk.setOverlay(!on).catch((err: unknown) => {
      // Without a backlight the overlay is the only way to blank the screen.
      if (!this.display.backlight) throw err;
    });
  }

  navigate(url: string): Promise<void> {
    return this.kiosk.navigate(url);
  }

  reload(hard: boolean): Promise<void> {
    return this.kiosk.reload(hard);
  }

  clearCache(): Promise<void> {
    return this.kiosk.clearCache();
  }

  touch(action: 'down' | 'move' | 'up', x: number, y: number): Promise<void> {
    return this.kiosk.touch(action, x, y);
  }

  key(input: { key: InputKey } | { text: string }): Promise<void> {
    return this.kiosk.key(input);
  }

  capture(source: MediaSource, opts: CaptureOptions): Promise<Buffer> {
    if (source === 'screen') return this.kiosk.screenshot(opts.maxWidth, opts.quality);
    const cam = this.camera(opts.cameraId);
    return snapshot(cam, opts.maxWidth, opts.quality, this.rotationOf(cam));
  }

  openStream(
    source: MediaSource,
    opts: StreamOptions,
    onFrame: (data: Buffer, capturedAt: number) => void,
    onEnd: (why: string) => void,
  ): Promise<() => void> {
    if (source === 'camera') {
      const encoder = opts.codec === 'h264' ? this.encoder : null;
      const cam = this.camera(opts.cameraId);
      const rotation = this.rotationOf(cam);
      const stop = stream(cam, { ...opts, rotation }, encoder, onFrame, onEnd);
      return Promise.resolve(stop);
    }
    return Promise.resolve(this.kiosk.stream(opts, onFrame));
  }

  exec(argv: string[], timeoutMs: number, asRoot: boolean) {
    return runCommand(argv, timeoutMs, asRoot);
  }

  reboot(): Promise<void> {
    return (this.opts.system?.reboot ?? reboot)();
  }

  /** systemd restarts the service (Restart=always). */
  restartAgent(): Promise<void> {
    if (this.opts.system) return this.opts.system.restartAgent();
    setTimeout(() => process.exit(0), 200);
    return Promise.resolve();
  }

  async update(params: UpdateParams): Promise<void> {
    if (!this.opts.updates) throw new CommandError('not_supported', 'updates not supported');
    this.ctx.log(`updating to ${params.version}`);
    await this.opts.updates.update(params, () => {
      this.reportFailedUpdate().catch((err: unknown) =>
        this.ctx.log(`update status: ${String(err)}`),
      );
    });
  }

  /** Tells the controller, once, that an update failed. Only useful while connected. */
  async reportFailedUpdate(): Promise<void> {
    const failure = await this.opts.updates?.unreportedFailure();
    if (!failure) return;
    const { id, version, error } = failure;
    this.ctx.log(`update to ${version} failed: ${error}`);
    // Offline, it is told on the next connect instead (main.ts calls this when accepted).
    if (this.ctx.event('agent.updateFailed', { version, error })) {
      await this.opts.updates!.markReported(id);
    }
  }

  /** Looks again on every connect until it finds one: the graphics may not be ready at boot. */
  private async canEncode(): Promise<boolean> {
    if (this.encoder) return true;
    const found = this.opts.video
      ? { encoder: this.opts.video.encoder, why: 'none' }
      : await findEncoder(this.opts.paths.dev);
    this.encoder = found.encoder;
    const why = found.encoder ? 'yes' : `no (${'why' in found ? found.why : ''})`;
    if (why !== this.encoderStatus) this.ctx.log(`video encoder: ${why}`);
    this.encoderStatus = why;
    return found.encoder !== null;
  }

  /** Read when a picture or stream starts; a stream keeps the rotation it started with. */
  private rotationOf(cam: SharedCamera): number {
    return cameraRotation(this.ctx.config, cam.name);
  }

  private camera(id: string | undefined): SharedCamera {
    const cam = id ? this.cameras.find((c) => c.id === id) : this.cameras[0];
    if (!cam) throw new CommandError('invalid_params', id ? `no camera ${id}` : 'no camera');
    return this.shared.get(cam.id)!;
  }
}

async function osName(proc: string): Promise<string> {
  const text = await readFile('/etc/os-release', 'utf8').catch(() => '');
  const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(text)?.[1];
  const kernel = (await readAttr(proc, 'sys/kernel/osrelease')) ?? release();
  return `${pretty ?? 'Linux'} (${kernel}, ${arch()})`;
}
