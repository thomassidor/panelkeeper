import {
  FrameKind,
  StreamDefaults,
  mediaId,
  type MediaFrame,
  type MediaSource,
} from '@panelkeeper/protocol';
import { HttpError } from './errors.ts';
import type { AgentHub, Logger } from './hub.ts';
import type { Settings } from './settings.ts';

/** One-shot frames held per device while its captures wait for their `result`. */
const MAX_ONE_SHOT_PER_DEVICE = 4;

export interface SnapshotOptions {
  maxWidth?: number;
  quality?: number;
  cameraId?: string;
}

export type Codec = 'jpeg' | 'h264';

export interface StreamOptions {
  /** `h264` needs a device with `camera.h264`. Default: `jpeg`. */
  codec?: Codec;
  fps?: number;
  maxWidth?: number;
  quality?: number;
  cameraId?: string;
}

/** A JPEG, or a picture of H.264. */
export type FrameListener = (data: Buffer, capturedAt: number) => void;

interface SharedStream {
  deviceId: string;
  source: MediaSource;
  cameraId: string | undefined;
  codec: Codec;
  streamId: string;
  viewers: Map<symbol, { onFrame: FrameListener; onEnd: () => void }>;
  keepalive: NodeJS.Timeout;
  idleTimer: NodeJS.Timeout | null;
  started: Promise<void>;
  /** When the last picture came, or the stream started. */
  lastFrameAt: number;
}

/**
 * Relays screen and camera images from agents to HTTP viewers (docs/03-controller.md §3):
 * - snapshots run `screen.capture` / `camera.snapshot`, cached for 2 s to absorb bursts;
 * - viewers of the same device's screen, or of the same camera, share one agent stream per codec, kept
 *   alive every 5 s and stopped 5 s after the last viewer leaves;
 * - a camera stream that brings no pictures for a while is ended, because a tablet has no way to say
 *   that its camera stopped.
 */
export class MediaRelay {
  /** One-shot frames by mediaId, waiting for their `result` (the frame arrives first). */
  private readonly oneShot = new Map<string, { frame: MediaFrame; expires: number }>();
  /** Captures waiting for a one-shot frame, by device: frames from other devices are dropped. */
  private readonly capturing = new Map<string, number>();
  private readonly cache = new Map<string, { jpeg: Buffer; capturedAt: number; expires: number }>();
  private readonly inflight = new Map<string, Promise<{ jpeg: Buffer; capturedAt: number }>>();
  private readonly streams = new Map<string, SharedStream>();
  private readonly hub: AgentHub;
  private readonly settings: Settings;
  private readonly log: Logger;

  constructor(hub: AgentHub, settings: Settings, log: Logger) {
    this.hub = hub;
    this.settings = settings;
    this.log = log;
    hub.on('frame', (deviceId: string, frame: MediaFrame) => this.onFrame(deviceId, frame));
    hub.on('offline', (deviceId: string) => this.onOffline(deviceId));
  }

  close(): void {
    for (const s of this.streams.values()) this.endStream(s, false);
    this.streams.clear();
  }

  private onFrame(deviceId: string, frame: MediaFrame): void {
    const source = frame.kind === FrameKind.Screen ? 'screen' : 'camera';
    const stream = [...this.streams.values()].find(
      (s) => s.streamId === frame.id && s.deviceId === deviceId && s.source === source,
    );
    if (stream) {
      stream.lastFrameAt = Date.now();
      const jpeg = Buffer.from(frame.payload);
      for (const v of stream.viewers.values()) v.onFrame(jpeg, frame.capturedAt);
      return;
    }
    // Hold a one-shot frame only while a capture waits for one from this device, and only a few,
    // so a device can't fill the controller's memory with frames nobody asked for.
    if (!this.capturing.has(deviceId)) return;
    const now = Date.now();
    const prefix = `${deviceId}/`;
    const own: string[] = [];
    for (const [id, f] of this.oneShot) {
      if (f.expires < now) this.oneShot.delete(id);
      else if (id.startsWith(prefix)) own.push(id);
    }
    while (own.length >= MAX_ONE_SHOT_PER_DEVICE) this.oneShot.delete(own.shift()!);
    this.oneShot.set(prefix + frame.id, { frame, expires: now + 30_000 });
  }

  private onOffline(deviceId: string): void {
    for (const s of [...this.streams.values()])
      if (s.deviceId === deviceId) this.endStream(s, false);
  }

  // ------------------------------------------------------------------ snapshots

  async snapshot(deviceId: string, source: MediaSource, opts: SnapshotOptions, actor: string) {
    const cacheKey = `${deviceId}/${source}/${opts.maxWidth ?? ''}/${opts.quality ?? ''}/${opts.cameraId ?? ''}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached;
    const running = this.inflight.get(cacheKey);
    if (running) return running;

    const p = this.capture(deviceId, source, opts, actor).finally(() =>
      this.inflight.delete(cacheKey),
    );
    this.inflight.set(cacheKey, p);
    const shot = await p;
    // Drop what has expired, or the cache keeps one picture per size and quality ever asked for.
    const now = Date.now();
    for (const [key, entry] of this.cache) if (entry.expires <= now) this.cache.delete(key);
    this.cache.set(cacheKey, {
      ...shot,
      expires: Date.now() + this.settings.timing.snapshotCacheMs,
    });
    return shot;
  }

  private async capture(
    deviceId: string,
    source: MediaSource,
    opts: SnapshotOptions,
    actor: string,
  ) {
    const name = source === 'screen' ? 'screen.capture' : 'camera.snapshot';
    const params: Record<string, unknown> = {};
    if (opts.maxWidth !== undefined) params.maxWidth = opts.maxWidth;
    if (opts.quality !== undefined) params.quality = opts.quality;
    if (source === 'camera' && opts.cameraId !== undefined) params.cameraId = opts.cameraId;
    // Snapshots are polled (Homey, thumbnails); keep them out of the audit log.
    this.capturing.set(deviceId, (this.capturing.get(deviceId) ?? 0) + 1);
    let res;
    try {
      res = await this.hub.command(deviceId, name, params, { actor, audit: false });
    } finally {
      const left = this.capturing.get(deviceId)! - 1;
      if (left > 0) this.capturing.set(deviceId, left);
      else this.capturing.delete(deviceId);
    }
    if (!res.ok) throw new HttpError(502, res.error.code, res.error.message);
    const id = String(res.data.mediaId);
    const entry = this.oneShot.get(`${deviceId}/${id}`);
    if (!entry) throw new HttpError(502, 'failed', 'device answered without sending the image');
    this.oneShot.delete(`${deviceId}/${id}`);
    return { jpeg: Buffer.from(entry.frame.payload), capturedAt: entry.frame.capturedAt };
  }

  // ------------------------------------------------------------------ streams

  /**
   * Adds a viewer to the device's shared stream, starting it if needed. Resolves once the agent
   * accepted the stream; returns a function that removes the viewer.
   */
  async watch(
    deviceId: string,
    source: MediaSource,
    opts: StreamOptions,
    onFrame: FrameListener,
    onEnd: () => void,
    actor: string,
  ): Promise<() => void> {
    const cameraId = source === 'camera' ? opts.cameraId : undefined;
    const codec = opts.codec ?? 'jpeg';
    const k = key(deviceId, source, cameraId, codec);
    let stream = this.streams.get(k);
    if (!stream) {
      const streamId = mediaId();
      const created: SharedStream = {
        deviceId,
        source,
        cameraId,
        codec,
        streamId,
        viewers: new Map(),
        idleTimer: null,
        keepalive: setInterval(
          () => this.keepAlive(created),
          this.settings.timing.streamKeepaliveIntervalMs,
        ),
        started: Promise.resolve(),
        lastFrameAt: Date.now(),
      };
      created.started = this.start(created, opts, actor).catch((err: unknown) => {
        this.endStream(created, false);
        throw err;
      });
      this.streams.set(k, created);
      stream = created;
    }
    if (stream.idleTimer) {
      clearTimeout(stream.idleTimer);
      stream.idleTimer = null;
    }
    const viewer = Symbol('viewer');
    stream.viewers.set(viewer, { onFrame, onEnd });
    const s = stream;
    try {
      await s.started;
    } catch (err) {
      s.viewers.delete(viewer);
      throw err;
    }
    return () => this.unwatch(s, viewer);
  }

  private keepAlive(s: SharedStream): void {
    if (s.source === 'camera' && Date.now() - s.lastFrameAt > this.settings.timing.cameraStallMs) {
      this.log.warn({ deviceId: s.deviceId, cameraId: s.cameraId }, 'the camera stopped');
      return this.endStream(s, true);
    }
    this.hub.sendKeepalive(s.deviceId, s.streamId);
  }

  private async start(s: SharedStream, opts: StreamOptions, actor: string): Promise<void> {
    const params: Record<string, unknown> = {
      streamId: s.streamId,
      fps: opts.fps ?? StreamDefaults.fps,
      maxWidth: opts.maxWidth ?? StreamDefaults.maxWidth,
      quality: opts.quality ?? StreamDefaults.quality,
    };
    if (s.cameraId !== undefined) params.cameraId = s.cameraId;
    if (s.codec !== 'jpeg') params.codec = s.codec; // older agents don't know it
    const name = s.source === 'screen' ? 'screen.stream.start' : 'camera.stream.start';
    const res = await this.hub.command(s.deviceId, name, params, { actor });
    if (!res.ok) throw new HttpError(502, res.error.code, res.error.message);
    s.lastFrameAt = Date.now();
    this.log.debug({ deviceId: s.deviceId, streamId: s.streamId }, 'stream started');
  }

  private unwatch(s: SharedStream, viewer: symbol): void {
    s.viewers.delete(viewer);
    if (s.viewers.size > 0 || s.idleTimer) return;
    s.idleTimer = setTimeout(() => {
      if (s.viewers.size === 0) this.endStream(s, true);
    }, this.settings.timing.streamIdleStopMs);
  }

  private endStream(s: SharedStream, tellAgent: boolean): void {
    clearInterval(s.keepalive);
    if (s.idleTimer) clearTimeout(s.idleTimer);
    const k = key(s.deviceId, s.source, s.cameraId, s.codec);
    if (this.streams.get(k) === s) this.streams.delete(k);
    for (const v of s.viewers.values()) v.onEnd();
    s.viewers.clear();
    if (tellAgent && this.hub.isOnline(s.deviceId)) {
      const name = s.source === 'screen' ? 'screen.stream.stop' : 'camera.stream.stop';
      this.hub
        .command(s.deviceId, name, { streamId: s.streamId }, { actor: 'controller', audit: false })
        .catch((err: unknown) => this.log.debug({ err: String(err) }, 'stream stop failed'));
    }
  }

  /** Active streams, for tests and diagnostics. */
  activeStreams() {
    return [...this.streams.values()].map((s) => ({
      deviceId: s.deviceId,
      source: s.source,
      cameraId: s.cameraId,
      codec: s.codec,
      streamId: s.streamId,
      viewers: s.viewers.size,
    }));
  }
}

function key(
  deviceId: string,
  source: MediaSource,
  cameraId: string | undefined,
  codec: Codec,
): string {
  return `${deviceId}/${source}/${cameraId ?? ''}/${codec}`;
}
