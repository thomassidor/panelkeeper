import { PersonDetector, PersonWatch } from '@panelkeeper/detect';
import type { EventBus } from './events.ts';
import type { AgentHub, Logger } from './hub.ts';
import type { MediaRelay } from './media.ts';
import type { Store } from './store.ts';

/** What the controller asks of a camera it watches: enough to see a person, little more. */
export const DETECTION_STREAM = { fps: 2, maxWidth: 640, quality: 70 } as const;

interface Watching {
  cameraId: string;
  wakeScreen: boolean;
  /** The screen was off when someone came, and this turned it on. */
  woke: boolean;
  watch: PersonWatch | null;
  unwatch: (() => void) | null;
  stopped: boolean;
}

export interface DetectionOptions {
  /** After a camera stream ends unasked, try again this much later. */
  retryAfterMs?: number;
  /** Tests give a stand-in; otherwise the model is loaded the first time it is needed. */
  detector?: () => Promise<PersonDetector>;
  goneAfterMs?: number;
}

/**
 * Watches cameras for people on behalf of tablets that can't (`03-controller.md` Decision 24):
 * those whose config names a camera in `detection`, with `where` "controller", or "auto" and no
 * `camera.detect`. It reports `person` events as if the tablet had sent them, and wakes the screen
 * if asked to.
 */
export class Detection {
  private readonly watching = new Map<string, Watching>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private detector: Promise<PersonDetector> | null = null;
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly hub: AgentHub;
  private readonly relay: MediaRelay;
  private readonly log: Logger;
  private readonly opts: DetectionOptions;

  constructor(
    store: Store,
    bus: EventBus,
    hub: AgentHub,
    relay: MediaRelay,
    log: Logger,
    opts: DetectionOptions = {},
  ) {
    this.store = store;
    this.bus = bus;
    this.hub = hub;
    this.relay = relay;
    this.log = log;
    this.opts = opts;
    for (const event of ['online', 'offline', 'config'])
      hub.on(event, (deviceId: string) => this.refresh(deviceId));
  }

  /** The devices being watched, for tests and diagnostics. */
  active(): { deviceId: string; cameraId: string }[] {
    return [...this.watching].map(([deviceId, w]) => ({ deviceId, cameraId: w.cameraId }));
  }

  close(): void {
    for (const t of this.retries.values()) clearTimeout(t);
    this.retries.clear();
    for (const deviceId of [...this.watching.keys()]) this.stop(deviceId);
    void this.detector?.then((d) => d.close()).catch(() => {});
  }

  /** Starts or stops watching the device, as its config and connection say. */
  refresh(deviceId: string): void {
    const want = this.wanted(deviceId);
    const now = this.watching.get(deviceId);
    if (now && want && now.cameraId === want.cameraId) {
      now.wakeScreen = want.wakeScreen;
      return;
    }
    if (now) this.stop(deviceId);
    if (want) void this.start(deviceId, want.cameraId, want.wakeScreen);
  }

  private wanted(deviceId: string): { cameraId: string; wakeScreen: boolean } | null {
    if (!this.hub.isOnline(deviceId)) return null;
    const detection = this.store.getConfig(deviceId)?.config.detection;
    const cameraId = detection?.cameraId;
    if (!detection || !cameraId) return null;
    const device = this.store.getDevice(deviceId);
    if (!device?.hello?.cameras.some((c) => c.id === cameraId)) return null;
    const tabletCan = device.capabilities.includes('camera.detect');
    if (detection.where === 'tablet' || (detection.where === 'auto' && tabletCan)) return null;
    return { cameraId, wakeScreen: detection.wakeScreen };
  }

  private async start(deviceId: string, cameraId: string, wakeScreen: boolean): Promise<void> {
    const w: Watching = {
      cameraId,
      wakeScreen,
      woke: false,
      watch: null,
      unwatch: null,
      stopped: false,
    };
    this.watching.set(deviceId, w);
    try {
      const detector = await this.loadDetector();
      if (w.stopped) return;
      w.watch = new PersonWatch({
        detector,
        goneAfterMs: this.opts.goneAfterMs,
        onChange: (present, score) => this.report(deviceId, w, present, score),
        log: (message) => this.log.warn({ deviceId }, message),
      });
      const unwatch = await this.relay.watch(
        deviceId,
        'camera',
        { ...DETECTION_STREAM, cameraId },
        (jpeg) => w.watch?.push(jpeg),
        () => this.ended(deviceId, w),
        'detection',
      );
      if (w.stopped) unwatch();
      else w.unwatch = unwatch;
      this.log.info({ deviceId, cameraId }, 'watching for people');
    } catch (err) {
      this.log.warn({ deviceId, err: String(err) }, 'person detection could not start');
      this.ended(deviceId, w);
    }
  }

  /** The camera stream ended without being asked to: try again a little later. */
  private ended(deviceId: string, w: Watching): void {
    if (w.stopped || this.watching.get(deviceId) !== w) return;
    this.stop(deviceId);
    if (this.retries.has(deviceId)) return;
    const timer = setTimeout(() => {
      this.retries.delete(deviceId);
      this.refresh(deviceId);
    }, this.opts.retryAfterMs ?? 10_000);
    timer.unref();
    this.retries.set(deviceId, timer);
  }

  private stop(deviceId: string): void {
    const w = this.watching.get(deviceId);
    if (!w) return;
    this.watching.delete(deviceId);
    w.stopped = true;
    w.unwatch?.();
    w.watch?.stop(); // reports "gone" if someone was there
  }

  private report(deviceId: string, w: Watching, present: boolean, score: number): void {
    this.bus.publish({
      type: 'device.event',
      deviceId,
      data: { event: 'person', data: { cameraId: w.cameraId, present, score } },
    });
    if (!w.wakeScreen || !this.hub.isOnline(deviceId)) return;
    if (present) {
      if (this.store.getState(deviceId)?.screen.on !== false) return;
      w.woke = true;
      this.setPower(deviceId, true);
    } else if (w.woke) {
      w.woke = false;
      this.setPower(deviceId, false);
    }
  }

  private setPower(deviceId: string, on: boolean): void {
    this.hub
      .command(deviceId, 'display.setPower', { on }, { actor: 'detection' })
      .catch((err: unknown) => this.log.warn({ deviceId, err: String(err) }, 'wake failed'));
  }

  private loadDetector(): Promise<PersonDetector> {
    this.detector ??= (this.opts.detector ?? (() => PersonDetector.load()))();
    this.detector.catch(() => (this.detector = null)); // try again next time
    return this.detector;
  }
}
