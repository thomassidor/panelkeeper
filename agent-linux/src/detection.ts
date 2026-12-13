import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentContext } from '@panelkeeper/agent-core';
import { PersonDetector, PersonWatch } from '@panelkeeper/detect';
import { cameraRotation, type DeviceConfig } from '@panelkeeper/protocol';
import { stream, type SharedCamera } from './camera.ts';

/** What the tablet takes from its camera to look for people. */
const PICTURES = { codec: 'jpeg', fps: 2, maxWidth: 640, quality: 70 } as const;

export interface DetectionOptions {
  /** Tests give a stand-in; otherwise the model that came with the agent. */
  load?: () => Promise<PersonDetector>;
  goneAfterMs?: number;
  retryAfterMs?: number;
}

/** The model next to agent.mjs in a release; in a checkout, the package finds its own. */
function bundledModel(): string | undefined {
  const file = join(dirname(fileURLToPath(import.meta.url)), 'model/yolox_nano.onnx');
  return existsSync(file) ? file : undefined;
}

/**
 * Person detection on the tablet itself (`04-agent-linux.md` Decision 23): watches the camera that
 * `detection.cameraId` names when `where` is "tablet" or "auto", sends `person` events, and wakes
 * the screen if asked to.
 */
export class TabletDetection {
  private readonly ctx: AgentContext;
  private readonly camera: (id: string) => SharedCamera | null;
  private readonly opts: DetectionOptions;
  private detector: Promise<PersonDetector | null> | null = null;
  private current: {
    cameraId: string;
    rotation: number;
    watch: PersonWatch;
    stop: () => void;
    woke: boolean;
  } | null = null;
  private retry: NodeJS.Timeout | null = null;

  constructor(
    ctx: AgentContext,
    camera: (id: string) => SharedCamera | null,
    opts: DetectionOptions = {},
  ) {
    this.ctx = ctx;
    this.camera = camera;
    this.opts = opts;
  }

  /** Whether the model loads here, for the `camera.detect` capability. Tried once. */
  async available(): Promise<boolean> {
    this.detector ??= (this.opts.load ?? (() => PersonDetector.load(bundledModel())))().catch(
      (err: unknown) => {
        this.ctx.log(`person detection: no (${err instanceof Error ? err.message : String(err)})`);
        return null;
      },
    );
    return (await this.detector) !== null;
  }

  /** Starts, changes or stops watching as the config says. */
  async apply(cfg: DeviceConfig | null): Promise<void> {
    const d = cfg?.detection;
    const cameraId = d && d.where !== 'controller' ? d.cameraId : null;
    // People are found best upright, so a new rotation starts the watch again.
    const rotation = cameraId ? cameraRotation(cfg, cameraId) : 0;
    if (this.current?.cameraId === cameraId && this.current.rotation === rotation) return;
    this.stop();
    if (!cameraId) return;
    const camera = this.camera(cameraId);
    const detector = (await this.available()) ? await this.detector : null;
    if (!camera || !detector || this.current) return;

    const watch = new PersonWatch({
      detector,
      goneAfterMs: this.opts.goneAfterMs,
      onChange: (present, score) => this.report(cameraId, present, score),
      log: (line) => this.ctx.log(line),
    });
    const stop = stream(
      camera,
      { ...PICTURES, rotation },
      null,
      (jpeg) => watch.push(jpeg),
      (why) => this.ended(cameraId, why),
    );
    this.current = { cameraId, rotation, watch, stop, woke: false };
    this.ctx.log(`watching ${cameraId} for people`);
  }

  stop(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const c = this.current;
    if (!c) return;
    c.stop();
    c.watch.stop(); // reports "gone" if someone was there, while this.current still says who
    this.current = null;
  }

  /** The camera stopped by itself (unplugged, ffmpeg died): try again a little later. */
  private ended(cameraId: string, why: string): void {
    if (this.current?.cameraId !== cameraId) return;
    this.ctx.log(`person detection: camera ended (${why})`);
    this.stop();
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.apply(this.ctx.config);
    }, this.opts.retryAfterMs ?? 10_000);
    this.retry.unref();
  }

  private report(cameraId: string, present: boolean, score: number): void {
    this.ctx.event('person', { cameraId, present, score });
    const c = this.current;
    if (!c || !this.ctx.config?.detection?.wakeScreen) return;
    if (present && this.ctx.state.screen.on === false) {
      c.woke = true;
      void this.ctx.setPower(true, 'person').catch(() => undefined);
    } else if (!present && c.woke) {
      c.woke = false;
      void this.ctx.setPower(false, 'person gone').catch(() => undefined);
    }
  }
}
