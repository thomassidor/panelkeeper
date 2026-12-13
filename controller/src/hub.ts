import { createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CloseCode,
  Commands,
  INTERLEAVING_COMMANDS,
  SUPPORTED_PROTOCOL_VERSIONS,
  Timing,
  applyStatePatch,
  decodeMediaFrame,
  diffState,
  emptyState,
  envelope,
  isKnownCommand,
  parseAgentMessage,
  ulid,
  validateCommandParams,
  type AgentMessage,
  type DeviceState,
  type HelloMessage,
  type MediaFrame,
  type ResultMessage,
} from '@panelkeeper/protocol';
import { verifySecret } from './crypto.ts';
import { HttpError } from './errors.ts';
import type { EventBus } from './events.ts';
import type { Settings } from './settings.ts';
import type { DeviceRow, Store } from './store.ts';

/** How long a device secret that passed argon2 is accepted by its SHA-256 alone. */
const KNOWN_SECRET_TTL_MS = 60 * 60_000;
/** Argon2 checks of device secrets that may run at once, and wait for a turn, before more are refused. */
const SECRET_CHECKS_RUNNING = 4;
const SECRET_CHECKS_WAITING = 32;
/** The standard WebSocket close code for "try again later": agents reconnect with backoff. */
const TRY_AGAIN_LATER = 1013;

export interface Logger {
  info(obj: object | string, msg?: string): void;
  warn(obj: object | string, msg?: string): void;
  debug(obj: object | string, msg?: string): void;
}

interface Connection {
  ws: WebSocket;
  deviceId: string;
  hello: HelloMessage | null;
  lastPongAt: number;
  pingTimer: NodeJS.Timeout | null;
  /** Serialises commands per device (stream start/stop and updates bypass it, protocol §5). */
  queue: Promise<unknown>;
}

interface Pending {
  deviceId: string;
  name: string;
  resolve: (r: ResultMessage) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export type CommandOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: { code: string; message: string } };

/**
 * Owns all agent WebSocket connections: authentication, hello, state, config push, the command
 * round-trip and media frames. Emits `frame` (deviceId, MediaFrame), `online` and `offline`.
 */
export class AgentHub extends EventEmitter {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private readonly connections = new Map<string, Connection>();
  private readonly pending = new Map<string, Pending>();
  /** SHA-256 of secrets that passed argon2, by device; device secrets are long and random. */
  private readonly knownSecrets = new Map<
    string,
    { phc: string; digest: Buffer; expires: number }
  >();
  private secretChecks = 0;
  private readonly secretCheckQueue: (() => void)[] = [];
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly settings: Settings;
  private readonly log: Logger;

  constructor(store: Store, bus: EventBus, settings: Settings, log: Logger) {
    super();
    this.store = store;
    this.bus = bus;
    this.settings = settings;
    this.log = log;
  }

  isOnline(deviceId: string): boolean {
    return this.connections.get(deviceId)?.hello != null;
  }

  onlineDeviceIds(): string[] {
    return [...this.connections.values()].filter((c) => c.hello).map((c) => c.deviceId);
  }

  close(): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new HttpError(503, 'shutting_down', 'controller is shutting down'));
    }
    this.pending.clear();
    for (const c of this.connections.values()) {
      if (c.pingTimer) clearInterval(c.pingTimer);
      c.ws.terminate();
    }
    this.connections.clear();
    this.wss.close();
  }

  // ------------------------------------------------------------------ connection setup

  /** Handles `GET /agent/ws` upgrades. Auth failures are sent as close code 4003 after upgrading. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Verify before upgrading so no message can arrive before the handlers are attached. Node
    // drops its own error listener from upgraded sockets and `ws` only adds one in handleUpgrade,
    // so a connection reset while the secret is checked would otherwise crash the process.
    const onError = (): void => {
      socket.destroy();
    };
    socket.on('error', onError);
    void this.authenticate(req.headers.authorization)
      .catch((err: unknown) => {
        if (err instanceof HttpError && err.code === 'busy') return 'busy' as const;
        this.log.warn({ err: String(err) }, 'agent auth error');
        return null;
      })
      .then((device) => {
        socket.off('error', onError);
        if (socket.destroyed) return;
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          if (device === 'busy') ws.close(TRY_AGAIN_LATER, 'busy');
          else if (device) this.accept(ws, device.id);
          else ws.close(CloseCode.AuthFailed, 'auth failed');
        });
      });
  }

  /**
   * The device a `Bearer <deviceId>:<secret>` header belongs to. Throws a 503 `busy` HttpError
   * when too many secrets are waiting to be checked, so the device tries again soon.
   */
  async authenticate(authorization: string | undefined): Promise<DeviceRow | null> {
    const m = /^Bearer ([^:\s]+):(\S+)$/.exec(authorization ?? '');
    if (!m) return null;
    const device = this.store.getDevice(m[1]!);
    if (!device || device.revokedAt) return null;
    // Argon2 is slow on purpose, so a known secret skips it and unknown ones take turns: anyone
    // who knows a device id could otherwise keep the controller busy hashing.
    const digest = createHash('sha256').update(m[2]!).digest();
    const known = this.knownSecrets.get(device.id);
    if (known && known.phc === device.secretHash && known.expires > Date.now()) {
      if (timingSafeEqual(known.digest, digest)) return device;
    }
    if (!(await this.checkSecret(m[2]!, device.secretHash))) return null;
    this.knownSecrets.set(device.id, {
      phc: device.secretHash,
      digest,
      expires: Date.now() + KNOWN_SECRET_TTL_MS,
    });
    return device;
  }

  /** `verifySecret`, a few at a time; throws `busy` at once when too many are waiting. */
  private async checkSecret(secret: string, phc: string): Promise<boolean> {
    if (this.secretChecks >= SECRET_CHECKS_RUNNING) {
      if (this.secretCheckQueue.length >= SECRET_CHECKS_WAITING)
        throw new HttpError(503, 'busy', 'too many devices are signing in; try again soon');
      await new Promise<void>((r) => this.secretCheckQueue.push(r));
    } else {
      this.secretChecks++;
    }
    try {
      return await verifySecret(secret, phc);
    } finally {
      const next = this.secretCheckQueue.shift();
      if (next)
        next(); // hands its turn on
      else this.secretChecks--;
    }
  }

  private accept(ws: WebSocket, deviceId: string): void {
    const conn: Connection = {
      ws,
      deviceId,
      hello: null,
      lastPongAt: Date.now(),
      pingTimer: null,
      queue: Promise.resolve(),
    };
    const helloTimer = setTimeout(
      () => ws.close(CloseCode.InvalidHello, 'no hello'),
      this.settings.timing.helloTimeoutMs,
    );

    ws.on('pong', () => (conn.lastPongAt = Date.now()));
    ws.on('message', (data, isBinary) => {
      const buf = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
      if (isBinary) {
        if (conn.hello) this.onFrame(conn, buf);
        return;
      }
      const parsed = parseAgentMessage(buf.toString('utf8'));
      if (!parsed.ok) {
        this.log.warn({ deviceId, errors: parsed.errors }, 'invalid agent message');
        if (!conn.hello) {
          clearTimeout(helloTimer);
          const code = unsupportedVersion(buf)
            ? CloseCode.ProtocolUnsupported
            : CloseCode.InvalidHello;
          ws.close(
            code,
            code === CloseCode.InvalidHello ? 'invalid hello' : 'protocol unsupported',
          );
        }
        return;
      }
      const msg = parsed.value;
      if (!conn.hello) {
        clearTimeout(helloTimer);
        this.onHello(conn, msg);
        return;
      }
      this.onMessage(conn, msg);
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      this.onClose(conn);
    });
    ws.on('error', (err) => this.log.warn({ deviceId, err: err.message }, 'agent socket error'));
  }

  private onHello(conn: Connection, msg: AgentMessage): void {
    if (msg.type !== 'hello') {
      conn.ws.close(CloseCode.InvalidHello, 'first message must be hello');
      return;
    }
    if (msg.deviceId !== conn.deviceId) {
      conn.ws.close(CloseCode.InvalidHello, 'deviceId does not match credentials');
      return;
    }
    if (
      !SUPPORTED_PROTOCOL_VERSIONS.includes(msg.protocol) ||
      !SUPPORTED_PROTOCOL_VERSIONS.includes(msg.v)
    ) {
      conn.ws.close(CloseCode.ProtocolUnsupported, 'protocol unsupported');
      return;
    }
    // Removed after its secret was checked but before this hello: `disconnect` only reaches
    // connections that have said hello, so look again.
    if (this.store.getDevice(conn.deviceId)?.revokedAt !== null) {
      conn.ws.close(CloseCode.AuthFailed, 'device revoked');
      return;
    }
    const previous = this.connections.get(conn.deviceId);
    if (previous && previous !== conn) {
      // The agent dropped that connection's streams and commands; end them here too, but
      // don't announce the device offline: it is back already.
      this.endSession(previous, false);
      previous.ws.close(CloseCode.Replaced, 'replaced by a newer connection');
    }
    conn.hello = msg;
    this.connections.set(conn.deviceId, conn);
    this.store.recordHello(conn.deviceId, msg);

    conn.pingTimer = setInterval(() => {
      if (Date.now() - conn.lastPongAt > this.settings.timing.offlineAfterMs) {
        this.log.info({ deviceId: conn.deviceId }, 'agent missed pongs; dropping');
        conn.ws.terminate();
        return;
      }
      conn.ws.ping();
    }, this.settings.timing.pingIntervalMs);

    this.pushConfig(conn.deviceId);
    this.log.info({ deviceId: conn.deviceId, agentVersion: msg.agentVersion }, 'device online');
    this.bus.publish({
      type: 'device.online',
      deviceId: conn.deviceId,
      data: { agentVersion: msg.agentVersion },
    });
    this.emit('online', conn.deviceId);
  }

  private onClose(conn: Connection): void {
    if (conn.pingTimer) clearInterval(conn.pingTimer);
    if (this.connections.get(conn.deviceId) !== conn) return; // replaced, or never said hello
    this.endSession(conn, true);
  }

  /**
   * Ends a connection's session: its commands fail and its streams end (the `offline` event).
   * `announce` publishes `device.offline`; not when a newer connection replaced it.
   */
  private endSession(conn: Connection, announce: boolean): void {
    this.connections.delete(conn.deviceId);
    this.store.touchDevice(conn.deviceId);
    for (const [id, p] of this.pending) {
      if (p.deviceId !== conn.deviceId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new HttpError(409, 'device_offline', 'device disconnected before answering'));
    }
    if (announce) {
      this.log.info({ deviceId: conn.deviceId }, 'device offline');
      this.bus.publish({ type: 'device.offline', deviceId: conn.deviceId, data: {} });
    } else {
      this.log.info({ deviceId: conn.deviceId }, 'device reconnected; old connection replaced');
    }
    this.emit('offline', conn.deviceId);
  }

  // ------------------------------------------------------------------ incoming

  private onMessage(conn: Connection, msg: AgentMessage): void {
    const id = conn.deviceId;
    switch (msg.type) {
      case 'hello':
        this.log.warn({ deviceId: id }, 'duplicate hello ignored');
        return;
      case 'state':
        this.updateState(id, () => msg.state);
        return;
      case 'state.patch':
        this.updateState(id, (prev) => applyStatePatch(prev, msg.state));
        return;
      case 'result': {
        const p = this.pending.get(msg.id);
        if (!p || p.deviceId !== id) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg);
        return;
      }
      case 'event':
        this.bus.publish({
          type: 'device.event',
          deviceId: id,
          data: { event: msg.event, data: msg.data },
        });
        return;
      case 'config.applied':
        this.store.recordConfigApplied(id, msg.configVersion, msg.errors);
        this.bus.publish({
          type: 'device.config.applied',
          deviceId: id,
          data: { configVersion: msg.configVersion, ok: msg.ok, errors: msg.errors },
        });
        return;
    }
  }

  private updateState(deviceId: string, next: (prev: DeviceState) => DeviceState): void {
    const prev = this.store.getState(deviceId) ?? emptyState();
    const state = next(prev);
    this.store.putState(deviceId, state);
    const patch = diffState(prev, state);
    if (patch) this.bus.publish({ type: 'device.state', deviceId, data: { patch } });
  }

  private onFrame(conn: Connection, buf: Buffer): void {
    let frame: MediaFrame;
    try {
      frame = decodeMediaFrame(buf);
    } catch (err) {
      this.log.warn({ deviceId: conn.deviceId, err: String(err) }, 'bad media frame');
      return;
    }
    this.emit('frame', conn.deviceId, frame);
  }

  // ------------------------------------------------------------------ outgoing

  private send(deviceId: string, msg: Record<string, unknown> & { type: string }): boolean {
    const conn = this.connections.get(deviceId);
    if (!conn?.hello) return false;
    conn.ws.send(JSON.stringify({ ...envelope(), ...msg }));
    return true;
  }

  /** Sends the stored desired config, if the device is online, and tells listeners it changed. */
  pushConfig(deviceId: string): boolean {
    const row = this.store.getConfig(deviceId);
    if (!row) return false;
    this.emit('config', deviceId);
    return this.send(deviceId, { type: 'config', configVersion: row.version, config: row.config });
  }

  sendKeepalive(deviceId: string, streamId: string): boolean {
    return this.send(deviceId, { type: 'stream.keepalive', streamId });
  }

  /**
   * Sends a command and waits for its `result`. Throws `HttpError` for problems the controller
   * detects (unknown device, bad params, missing capability, offline, timeout); agent-side
   * failures come back as `{ ok: false }`.
   */
  async command(
    deviceId: string,
    name: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; actor: string; audit?: boolean },
  ): Promise<CommandOutcome> {
    const device = this.store.getDevice(deviceId);
    if (!device || device.revokedAt) throw new HttpError(404, 'not_found', 'no such device');
    const check = validateCommandParams(name, params);
    if (!check.ok) throw new HttpError(400, check.code, check.message);
    const capability = isKnownCommand(name) ? Commands[name].capability : null;
    const conn = this.connections.get(deviceId);
    if (!conn?.hello) throw new HttpError(409, 'device_offline', 'device is offline');
    if (capability && !conn.hello.capabilities.includes(capability)) {
      throw new HttpError(400, 'not_supported', `device does not report capability ${capability}`);
    }

    const timeoutMs = opts.timeoutMs ?? Timing.defaultCommandTimeoutMs;
    const run = () => this.roundTrip(deviceId, name, params, timeoutMs);
    const interleave = INTERLEAVING_COMMANDS.has(name);
    const promise = interleave ? run() : (conn.queue = conn.queue.catch(() => undefined).then(run));

    let outcome: CommandOutcome | undefined;
    let failure: HttpError | undefined;
    try {
      const result = (await promise) as ResultMessage;
      outcome = result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
      return outcome;
    } catch (err) {
      failure = err instanceof HttpError ? err : new HttpError(500, 'failed', String(err));
      throw failure;
    } finally {
      const audited = opts.audit === false ? null : auditParams(name, params);
      if (audited) {
        this.store.audit({
          actor: opts.actor,
          deviceId,
          action: `cmd:${name}`,
          params: audited,
          result: outcome ?? {
            ok: false,
            error: { code: failure?.code, message: failure?.message },
          },
        });
      }
    }
  }

  private roundTrip(
    deviceId: string,
    name: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<ResultMessage> {
    return new Promise((resolve, reject) => {
      const id = ulid();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(504, 'timeout', `no result for ${name} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { deviceId, name, resolve, reject, timer });
      if (!this.send(deviceId, { type: 'cmd', id, name, params, timeoutMs })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new HttpError(409, 'device_offline', 'device is offline'));
      }
    });
  }

  /** Closes a device's connection with 4003 (used on revoke). */
  disconnect(deviceId: string, reason: string): void {
    this.connections.get(deviceId)?.ws.close(CloseCode.AuthFailed, reason);
  }
}

/** A hello from a newer (or older) agent may not match our schema; tell it so with 4010. */
function unsupportedVersion(raw: Buffer): boolean {
  try {
    const m = JSON.parse(raw.toString('utf8')) as {
      type?: unknown;
      v?: unknown;
      protocol?: unknown;
    };
    if (m.type !== 'hello') return false;
    const ok = (x: unknown) => typeof x === 'number' && SUPPORTED_PROTOCOL_VERSIONS.includes(x);
    return !ok(m.v) || (m.protocol !== undefined && !ok(m.protocol));
  } catch {
    return false;
  }
}

/**
 * What the audit log keeps of a command's params, or null to keep nothing (protocol Decision 17):
 * a touch only where it starts, not every move, and typed text only as its length, as it may be a
 * password.
 */
export function auditParams(
  name: string,
  params: Record<string, unknown>,
): Record<string, unknown> | null {
  if (name === 'input.touch') return params.action === 'down' ? params : null;
  if (name === 'input.key' && typeof params.text === 'string')
    return { text: `(${[...params.text].length} characters)` };
  return params;
}
