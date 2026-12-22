import { randomBytes } from 'node:crypto';

/** Events published on `GET /api/v1/events` (docs/03-controller.md §3). */
export type ControllerEvent =
  | { type: 'device.online'; deviceId: string; data: { agentVersion: string } }
  | { type: 'device.offline'; deviceId: string; data: Record<string, never> }
  | { type: 'device.removed'; deviceId: string; data: Record<string, never> }
  | { type: 'device.state'; deviceId: string; data: { patch: unknown } }
  | { type: 'device.event'; deviceId: string; data: { event: string; data: unknown } }
  | {
      type: 'device.config.applied';
      deviceId: string;
      data: { configVersion: number; ok: boolean; errors: unknown[] };
    }
  | {
      type: 'deployment';
      deviceId: string;
      data: { id: string; version: string; status: string; error: string | null };
    };

export interface StoredEvent {
  /** `<epoch>-<seq>`; the epoch changes on every controller start. */
  id: string;
  seq: number;
  ts: string;
  event: ControllerEvent;
}

type Listener = (e: StoredEvent) => void;

/**
 * In-memory pub/sub with a ring buffer for `Last-Event-ID` replay. Event ids carry a per-process
 * epoch, so a client resuming with an id from before a restart (or one older than the buffer) is
 * told to resync instead of silently missing events.
 */
export class EventBus {
  private readonly buffer: StoredEvent[] = [];
  private readonly listeners = new Set<Listener>();
  private seq = 0;
  readonly epoch = randomBytes(4).toString('hex');

  private readonly capacity: number;

  constructor(capacity = 500) {
    this.capacity = capacity;
  }

  publish(event: ControllerEvent): StoredEvent {
    this.seq += 1;
    const stored = {
      id: `${this.epoch}-${this.seq}`,
      seq: this.seq,
      ts: new Date().toISOString(),
      event,
    };
    this.buffer.push(stored);
    if (this.buffer.length > this.capacity) this.buffer.shift();
    for (const l of this.listeners) l(stored);
    return stored;
  }

  /** Where the stream is now: a client that has seen nothing yet resumes from here. */
  get lastId(): string {
    return `${this.epoch}-${this.seq}`;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Events after `lastEventId`, or `null` if that id can't be resumed from (other epoch, or
   * already dropped from the buffer) and the client must resync.
   */
  since(lastEventId: string): StoredEvent[] | null {
    const m = /^([0-9a-f]+)-(\d+)$/.exec(lastEventId);
    if (!m || m[1] !== this.epoch) return null;
    const seq = Number(m[2]);
    const oldest = this.buffer[0]?.seq ?? this.seq + 1;
    if (seq < oldest - 1) return null;
    return this.buffer.filter((e) => e.seq > seq);
  }
}
