import { EventEmitter } from 'node:events';
import { ControllerClient, TokenRefused, type Connection, type PanelInfo } from './controller.ts';
import type { Translate } from './i18n.ts';
import { SseParser, type SseEvent } from './sse.ts';

interface PanelEvents {
  /** Something about this panel (or all of them) may have changed. */
  change: [id: string | null];
  /** Its config changed. */
  config: [id: string];
  online: [id: string];
  offline: [id: string];
  /** Its agent connected again, or (null) the controller restarted: events may have been lost. */
  restarted: [id: string | null];
  /**
   * An event from the panel itself, such as a touch. A `stale` one, received long after it
   * happened, still changes what Homey shows, but starts no Flow.
   */
  event: [id: string, name: string, data: Record<string, unknown>, stale: boolean];
}

interface Panel {
  info: PanelInfo;
  /** Like `info.online`, but lasting through a short absence. */
  online: boolean;
  absence: NodeJS.Timeout | null;
}

/**
 * Everything the controller knows about the panels, kept up to date over one event stream that
 * reconnects by itself.
 */
export class Panels extends EventEmitter<PanelEvents> {
  readonly timing = {
    /** How long a panel may be gone, e.g. to restart for an update, before it counts as offline. */
    graceMs: 20_000,
    /** The same after a gap: agents wait up to 72 s before they try a controller that was away again. */
    graceAfterGapMs: 80_000,
    /** The same for the controller. */
    downMs: 20_000,
    /** First wait before reconnecting; doubles every time. */
    retryMs: 1_000,
    retryMaxMs: 60_000,
    /** A stream that lasted this long, or brought an event, starts the backoff over. */
    steadyMs: 30_000,
    /** The controller sends something at least every 25 s. */
    silenceMs: 70_000,
    /** Events older than this, received after a reconnect, start no Flows. */
    staleMs: 60_000,
  };
  /** Whether the controller can be reached; null before the first answer. */
  connected: boolean | null = null;
  /** Whether it can be reached but refuses the API token. */
  private refused = false;
  /** Null until it is set up. */
  client: ControllerClient | null = null;

  private readonly panels = new Map<string, Panel>();
  private readonly log: (message: string) => void;
  private readonly t: Translate;
  private connection: Connection | null = null;
  private stream: AbortController | null = null;
  private down: NodeJS.Timeout | null = null;
  private lastEventId: string | null = null;
  /** How far the controller's clock is ahead of Homey's, from its last answer's Date header. */
  private clockOffsetMs = 0;
  /** When the stream opened, on the controller's clock (whole seconds). */
  private openedAt = 0;

  constructor(log: (message: string) => void, t: Translate) {
    super();
    this.setMaxListeners(0); // one per paired panel
    this.log = log;
    this.t = t;
  }

  /** The client, or an error that asks to set up the app first. */
  requireClient(): ControllerClient {
    if (!this.client) throw new Error(this.t('error.setupFirst'));
    return this.client;
  }

  get(id: string): PanelInfo | undefined {
    return this.panels.get(id)?.info;
  }

  isOnline(id: string): boolean {
    return this.connected === true && this.panels.get(id)?.online === true;
  }

  /** Why a panel can't be used now, or null if it can. */
  problem(id: string): string | null {
    if (!this.client) return this.t('problem.setup');
    if (this.connected === null) return this.t('problem.connecting');
    if (this.refused) return this.t('problem.refused');
    if (!this.connected) return this.t('problem.unreachable');
    const panel = this.panels.get(id);
    if (!panel) return this.t('problem.removed');
    return panel.online ? null : this.t('problem.offline');
  }

  /** When the controller last heard from a panel, if the trouble is only that it is offline. */
  offlineSince(id: string): string | null {
    const panel = this.panels.get(id);
    if (!this.connected || !panel || panel.online) return null;
    return panel.info.lastSeenAt ?? null;
  }

  /** Connects to this controller from now on; null disconnects. The same one again does nothing. */
  configure(connection: Connection | null): void {
    const now = this.connection;
    if (now && connection && now.url === connection.url && now.token === connection.token) return;
    this.connection = connection;
    this.stream?.abort();
    this.stream = null;
    if (this.down) clearTimeout(this.down);
    this.down = null;
    this.connected = null;
    this.refused = false;
    this.lastEventId = null;
    this.client = connection && new ControllerClient(connection, this.t);
    if (this.client) {
      this.stream = new AbortController();
      void this.follow(this.client, this.stream.signal);
    } else {
      for (const p of this.panels.values()) if (p.absence) clearTimeout(p.absence);
      this.panels.clear();
    }
    this.emit('change', null);
  }

  private async follow(client: ControllerClient, stopped: AbortSignal): Promise<void> {
    // Failed connections in a row; one that opens and ends at once counts too.
    let failures = 0;
    while (!stopped.aborted) {
      const silence = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const heard = () => {
        clearTimeout(timer);
        timer = setTimeout(() => silence.abort(), this.timing.silenceMs);
      };
      let opened: number | null = null;
      let steady = false;
      try {
        heard();
        const signal = AbortSignal.any([stopped, silence.signal]);
        const res = await client.events(this.lastEventId, signal);
        // The header has whole seconds, so a clock less than 2 s off counts as right.
        const date = Date.parse(res.headers.get('date') ?? '');
        this.openedAt = date || 0;
        const offset = date - Date.now();
        this.clockOffsetMs = Math.abs(offset) >= 2000 ? offset : 0;
        // Events that arrive meanwhile wait in the socket.
        await this.refresh(client, null);
        if (stopped.aborted) return;
        this.isUp();
        opened = Date.now();
        const parser = new SseParser();
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
          heard();
          for (const e of parser.push(chunk)) {
            if (e.event) steady = true;
            await this.onEvent(client, e, stopped);
          }
        }
        this.isDown('the connection ended');
      } catch (err) {
        if (stopped.aborted) return;
        this.isDown(err instanceof Error ? err.message : String(err), err instanceof TokenRefused);
      } finally {
        clearTimeout(timer);
        // Closes the stream if it is still open, e.g. when fetching the panels failed.
        silence.abort();
      }
      if (steady || (opened !== null && Date.now() - opened >= this.timing.steadyMs)) failures = 0;
      const { retryMs, retryMaxMs } = this.timing;
      const wait = Math.min(retryMs * 2 ** Math.min(failures, 10), retryMaxMs);
      failures++;
      await sleep(wait * (0.8 + Math.random() * 0.4), stopped);
    }
  }

  private isUp(): void {
    if (this.down) clearTimeout(this.down);
    this.down = null;
    this.refused = false;
    if (this.connected) return;
    this.connected = true;
    this.log('connected to the controller');
    this.emit('change', null);
  }

  private isDown(reason: string, refused = false): void {
    this.log(`not connected to the controller: ${reason}`);
    // Nobody knows now whether they are back; the next connection tells.
    for (const p of this.panels.values()) {
      if (p.absence) clearTimeout(p.absence);
      p.absence = null;
    }
    const give = () => {
      this.down = null;
      this.connected = false;
      this.emit('change', null);
    };
    const changed = refused !== this.refused;
    this.refused = refused;
    // A refused token isn't a short absence that may pass: say so at once.
    if (this.connected === null || changed) {
      if (this.down) clearTimeout(this.down);
      give();
    } else if (this.connected && !this.down) this.down = setTimeout(give, this.timing.downMs);
  }

  /**
   * Fetches all panels. Their configs may have changed too: all of them after a (re)connect
   * (`about` null), else only that panel's, and new ones'.
   */
  private async refresh(client: ControllerClient, about: string | null): Promise<void> {
    const infos = await client.panels();
    if (client !== this.client) return;
    for (const [id, p] of this.panels) {
      if (infos.some((i) => i.id === id)) continue;
      if (p.absence) clearTimeout(p.absence);
      this.panels.delete(id);
    }
    for (const info of infos) {
      const known = this.panels.get(info.id);
      if (known) {
        known.info = info;
        const { graceMs, graceAfterGapMs } = this.timing;
        this.setOnline(known, info.online, about === null ? graceAfterGapMs : graceMs);
      } else {
        this.panels.set(info.id, { info, online: info.online, absence: null });
      }
      if (!known || about === null || about === info.id) this.emit('config', info.id);
    }
    this.emit('change', null);
  }

  private async onEvent(client: ControllerClient, e: SseEvent, stopped: AbortSignal) {
    if (stopped.aborted) return;
    if (e.id) this.lastEventId = e.id;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(e.data) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof data.deviceId === 'string' ? data.deviceId : '';
    const panel = this.panels.get(id);
    switch (e.event) {
      case 'resync':
        // Events were lost: the controller restarted, or we were away too long.
        this.emit('restarted', null);
        return;
      case 'device.online':
        // The agent (re)connected, also after a restart too short to count as offline.
        if (panel) this.emit('restarted', id);
        // It may be new, or report other capabilities than before.
        await this.refresh(client, id);
        return;
      case 'device.offline':
      case 'device.removed': // only newer controllers say so; a panel that was online goes offline too
        if (!panel) return;
        await this.refresh(client, id); // also tells a removed panel from one that is only offline
        return;
      case 'device.state':
        // The panels were fetched after the stream opened, so an older one, sent again after a
        // gap, is in there already: applying it would show, and tell Flows, what is long over.
        if (!panel || Date.parse(String(data.ts)) < this.openedAt) return;
        panel.info = { ...panel.info, state: merge(panel.info.state, data.patch) };
        this.emit('change', id);
        return;
      case 'device.config.applied':
        if (panel) this.emit('config', id);
        return;
      case 'device.event': {
        if (!panel || typeof data.event !== 'string') return;
        // On the controller's clock, so a Homey whose clock is off still starts Flows. An event
        // without a time counts as new.
        const age = Date.now() + this.clockOffsetMs - Date.parse(String(data.ts));
        const stale = age >= this.timing.staleMs;
        this.emit('event', id, data.event, (data.data ?? {}) as Record<string, unknown>, stale);
      }
    }
  }

  private setOnline(panel: Panel, online: boolean, graceMs: number): void {
    if (online) {
      if (panel.absence) clearTimeout(panel.absence);
      panel.absence = null;
      if (panel.online) return;
      panel.online = true;
      this.emit('online', panel.info.id);
    } else if (panel.online && !panel.absence) {
      panel.absence = setTimeout(() => {
        panel.absence = null;
        panel.online = false;
        this.emit('offline', panel.info.id);
        this.emit('change', panel.info.id);
      }, graceMs);
    }
  }
}

/** Applies a state patch: its sections replace only the fields they have. */
function merge(state: PanelInfo['state'], patch: unknown): PanelInfo['state'] {
  const next: Record<string, unknown> = { ...state };
  for (const [key, value] of Object.entries(patch ?? {})) {
    const section = typeof value === 'object' && value !== null;
    next[key] = section ? { ...(next[key] as object | null), ...value } : value;
  }
  return next;
}

function sleep(ms: number, stopped: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stopped.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    stopped.addEventListener('abort', done);
  });
}
