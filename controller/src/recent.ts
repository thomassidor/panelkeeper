import type { ControllerEvent, EventBus } from './events.ts';

/** One of a panel's recent events, in the shape `GET /events` sends it, plus its type. */
export type RecentEvent = { type: ControllerEvent['type']; deviceId: string; ts: string } & Record<
  string,
  unknown
>;

/**
 * What happened to each panel lately, for the Overview tab, and when someone was last in front of
 * its camera (03-controller.md Decision 32). Status reports, touches, people leaving and logs below
 * `warn` are left out, so the few lines shown say something. Kept in memory: a restart empties it.
 */
export class RecentEvents {
  private readonly events = new Map<string, RecentEvent[]>();
  private readonly personAt = new Map<string, string>();

  private readonly capacity: number;

  constructor(bus: EventBus, capacity = 30) {
    this.capacity = capacity;
    bus.subscribe(({ ts, event }) => {
      if (event.type === 'device.event' && event.data.event === 'person') {
        const present = (event.data.data as { present?: unknown } | null)?.present === true;
        if (present) this.personAt.set(event.deviceId, ts);
      }
      if (!notable(event)) return;
      const list = this.events.get(event.deviceId) ?? [];
      list.unshift({ type: event.type, deviceId: event.deviceId, ts, ...event.data });
      if (list.length > this.capacity) list.length = this.capacity;
      this.events.set(event.deviceId, list);
    });
  }

  /** Newest first. */
  list(deviceId: string): RecentEvent[] {
    return [...(this.events.get(deviceId) ?? [])];
  }

  lastPersonAt(deviceId: string): string | null {
    return this.personAt.get(deviceId) ?? null;
  }

  forget(deviceId: string): void {
    this.events.delete(deviceId);
    this.personAt.delete(deviceId);
  }
}

function notable(e: ControllerEvent): boolean {
  if (e.type === 'device.state' || e.type === 'device.removed') return false;
  if (e.type !== 'device.event') return true;
  const data = (e.data.data ?? {}) as { present?: unknown; level?: unknown };
  switch (e.data.event) {
    case 'touch':
      return false;
    case 'person':
      return data.present === true;
    case 'agent.log':
      return data.level === 'warn' || data.level === 'error';
    default:
      return true;
  }
}
