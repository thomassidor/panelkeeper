import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CloseCode,
  DEFAULT_CONFIG,
  SUPPORTED_PROTOCOL_VERSIONS,
  Timing,
  decodeMediaFrame,
  envelope,
  formatIssues,
  parseAgentMessage,
  ulid,
  validateCommandResult,
  validateEnrollRequest,
  type AgentMessage,
  type DeviceConfig,
  type HelloMessage,
  type MediaFrame,
  type ResultMessage,
} from '@panelkeeper/protocol';

/**
 * A minimal in-memory controller for testing agents. It implements only the agent side of the
 * protocol (enroll + WebSocket), validates every message it receives, and records everything.
 * It is not the real controller (that's `controller/`, milestone M1).
 */

interface StubDevice {
  id: string;
  secret: string;
  name: string;
  ws: WebSocket | null;
  hello: HelloMessage | null;
  configVersion: number;
  config: DeviceConfig;
  messages: AgentMessage[];
  frames: MediaFrame[];
}

interface PendingCommand {
  deviceId: string;
  name: string;
  resolve: (r: ResultMessage) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface StubControllerOptions {
  port?: number;
  host?: string;
  /** Override protocol timings (tests use short ones). */
  helloTimeoutMs?: number;
  /** How often to ping agents, as a real controller does; 0 = never. */
  pingIntervalMs?: number;
  log?: (line: string) => void;
}

export class StubController extends EventEmitter {
  readonly devices = new Map<string, StubDevice>();
  /** Messages that failed validation, with the reason. Tests assert this stays empty. */
  readonly invalid: { deviceId: string | null; raw: string; reason: string }[] = [];
  /** While true, every connection is closed at once with 1013, as a controller that is busy. */
  busy = false;
  private readonly tokens = new Map<string, number>();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly server: Server;
  private readonly wss: WebSocketServer;
  private readonly opts: StubControllerOptions;

  constructor(opts: StubControllerOptions = {}) {
    super();
    this.opts = opts;
    this.server = createServer((req, res) => void this.onHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      if (new URL(req.url ?? '/', 'http://x').pathname !== '/agent/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onSocket(ws, req));
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) =>
      this.server.listen(this.opts.port ?? 0, this.opts.host ?? '127.0.0.1', resolve),
    );
    return this.url;
  }

  get url(): string {
    const addr = this.server.address() as AddressInfo;
    const host = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
    return `http://${host}:${addr.port}`;
  }

  async close(): Promise<void> {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('stub closing'));
    }
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Registers an enrollment token usable `uses` times. */
  addToken(token: string, uses = 1): void {
    this.tokens.set(token, uses);
  }

  // ------------------------------------------------------------------ driving devices

  pushConfig(deviceId: string, patch: Partial<DeviceConfig> = {}): number {
    const dev = this.device(deviceId);
    dev.config = { ...dev.config, ...patch };
    dev.configVersion += 1;
    this.sendTo(dev, { type: 'config', configVersion: dev.configVersion, config: dev.config });
    return dev.configVersion;
  }

  command(
    deviceId: string,
    name: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = Timing.defaultCommandTimeoutMs,
  ): Promise<ResultMessage> {
    const dev = this.device(deviceId);
    if (!dev.ws) return Promise.reject(new Error('device_offline'));
    const id = ulid();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${name}`));
      }, timeoutMs);
      this.pending.set(id, { deviceId, name, resolve, reject, timer });
      this.sendTo(dev, { type: 'cmd', id, name, params, timeoutMs });
    });
  }

  keepalive(deviceId: string, streamId: string): void {
    this.sendTo(this.device(deviceId), { type: 'stream.keepalive', streamId });
  }

  /** Sends a device any message, valid or not, as a controller of another version might. */
  sendRaw(deviceId: string, message: Record<string, unknown>): void {
    this.sendTo(this.device(deviceId), message);
  }

  /** Revokes a device: closes its socket with 4003 and rejects future connections. */
  revoke(deviceId: string): void {
    const dev = this.device(deviceId);
    this.devices.delete(deviceId);
    dev.ws?.close(CloseCode.AuthFailed, 'revoked');
  }

  /** Resolves with the next message matching `pred` from `deviceId` (or any device). */
  waitFor<T extends AgentMessage>(
    pred: (m: AgentMessage, deviceId: string) => m is T,
    timeoutMs?: number,
  ): Promise<{ deviceId: string; message: T }>;
  waitFor(
    pred: (m: AgentMessage, deviceId: string) => boolean,
    timeoutMs?: number,
  ): Promise<{ deviceId: string; message: AgentMessage }>;
  waitFor(pred: (m: AgentMessage, deviceId: string) => boolean, timeoutMs = 5000) {
    return this.waitForEvent<{ deviceId: string; message: AgentMessage }>(
      'message',
      (e) => pred(e.message, e.deviceId),
      timeoutMs,
    );
  }

  waitForFrame(
    pred: (f: MediaFrame, deviceId: string) => boolean,
    timeoutMs = 5000,
  ): Promise<{ deviceId: string; frame: MediaFrame }> {
    return this.waitForEvent<{ deviceId: string; frame: MediaFrame }>(
      'frame',
      (e) => pred(e.frame, e.deviceId),
      timeoutMs,
    );
  }

  private waitForEvent<T>(event: string, pred: (e: T) => boolean, timeoutMs: number): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(event, listener);
        reject(new Error(`timed out waiting for ${event}`));
      }, timeoutMs);
      const listener = (e: T) => {
        if (!pred(e)) return;
        clearTimeout(timer);
        this.off(event, listener);
        resolve(e);
      };
      this.on(event, listener);
    });
  }

  // ------------------------------------------------------------------ HTTP

  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (req.method === 'GET' && path === '/healthz') {
      return json(res, 200, { ok: true, version: 'stub' });
    }
    if (req.method !== 'POST' || path !== '/agent/enroll') {
      return json(res, 404, { error: { code: 'not_found', message: `${req.method} ${path}` } });
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, { error: { code: 'invalid_json', message: 'body is not JSON' } });
    }
    const parsed = validateEnrollRequest(body);
    if (!parsed.ok) {
      this.invalid.push({
        deviceId: null,
        raw: JSON.stringify(body),
        reason: formatIssues(parsed.errors),
      });
      return json(res, 400, {
        error: { code: 'invalid_request', message: formatIssues(parsed.errors) },
      });
    }
    const { enrollmentToken, name } = parsed.value;
    const uses = this.tokens.get(enrollmentToken);
    if (uses === undefined)
      return json(res, 401, { error: { code: 'invalid_token', message: 'unknown token' } });
    if (uses <= 0) {
      return json(res, 410, { error: { code: 'token_expired_or_used', message: 'token used up' } });
    }
    this.tokens.set(enrollmentToken, uses - 1);

    const id = `dev_${ulid()}`;
    const secret = randomBytes(32).toString('base64');
    const devName = name ?? id;
    this.devices.set(id, {
      id,
      secret,
      name: devName,
      ws: null,
      hello: null,
      configVersion: 1,
      config: {
        ...DEFAULT_CONFIG,
        name: devName,
        kiosk: { ...DEFAULT_CONFIG.kiosk, url: 'https://example.com/' },
      },
      messages: [],
      frames: [],
    });
    this.log(`enrolled ${devName} as ${id}`);
    const host = req.headers.host ?? new URL(this.url).host;
    json(res, 201, {
      deviceId: id,
      deviceSecret: secret,
      artifactPublicKey: 'ed25519:' + Buffer.alloc(32).toString('base64'),
      wsUrl: `ws://${host}/agent/ws`,
    });
  }

  // ------------------------------------------------------------------ WebSocket

  private onSocket(ws: WebSocket, req: IncomingMessage): void {
    if (this.busy) {
      ws.close(CloseCode.TryAgainLater, 'busy');
      return;
    }
    const auth = /^Bearer ([^:]+):(.+)$/.exec(req.headers.authorization ?? '');
    const dev = auth ? this.devices.get(auth[1]!) : undefined;
    if (!dev || dev.secret !== auth?.[2]) {
      ws.close(CloseCode.AuthFailed, 'auth failed');
      return;
    }
    const helloTimer = setTimeout(
      () => ws.close(CloseCode.InvalidHello, 'no hello'),
      this.opts.helloTimeoutMs ?? Timing.helloTimeoutMs,
    );
    let greeted = false;
    const pingMs = this.opts.pingIntervalMs ?? Timing.pingIntervalMs;
    const pinger = pingMs > 0 ? setInterval(() => ws.ping(), pingMs) : null;

    ws.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBinary) {
        try {
          const frame = decodeMediaFrame(buf);
          dev.frames.push(frame);
          this.emit('frame', { deviceId: dev.id, frame });
        } catch (err) {
          this.invalid.push({ deviceId: dev.id, raw: '<binary>', reason: String(err) });
        }
        return;
      }
      const raw = buf.toString('utf8');
      const parsed = parseAgentMessage(raw);
      if (!parsed.ok) {
        this.invalid.push({ deviceId: dev.id, raw, reason: formatIssues(parsed.errors) });
        if (!greeted) ws.close(CloseCode.InvalidHello, 'invalid hello');
        return;
      }
      const msg = parsed.value;
      if (!greeted) {
        if (msg.type !== 'hello') {
          ws.close(CloseCode.InvalidHello, 'first message must be hello');
          return;
        }
        if (!SUPPORTED_PROTOCOL_VERSIONS.includes(msg.protocol)) {
          ws.close(CloseCode.ProtocolUnsupported, 'protocol unsupported');
          return;
        }
        greeted = true;
        clearTimeout(helloTimer);
        if (dev.ws && dev.ws !== ws) dev.ws.close(CloseCode.Replaced, 'replaced');
        dev.ws = ws;
        dev.hello = msg;
        this.log(`${dev.name} online (agent ${msg.agentVersion})`);
        this.sendTo(dev, { type: 'config', configVersion: dev.configVersion, config: dev.config });
        this.emit('online', dev.id);
      }
      dev.messages.push(msg);
      if (msg.type === 'result') this.onResult(dev, msg);
      this.emit('message', { deviceId: dev.id, message: msg });
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (pinger) clearInterval(pinger);
      if (dev.ws === ws) {
        dev.ws = null;
        this.log(`${dev.name} offline`);
        this.emit('offline', dev.id);
      }
    });
  }

  private onResult(dev: StubDevice, msg: ResultMessage): void {
    const p = this.pending.get(msg.id);
    if (!p || p.deviceId !== dev.id) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) {
      const check = validateCommandResult(p.name, msg.data);
      if (!check.ok)
        this.invalid.push({
          deviceId: dev.id,
          raw: JSON.stringify(msg),
          reason: formatIssues(check.errors),
        });
    }
    p.resolve(msg);
  }

  private sendTo(dev: StubDevice, msg: Record<string, unknown>): void {
    dev.ws?.send(JSON.stringify({ ...envelope(), ...msg }));
  }

  private device(id: string): StubDevice {
    const dev = this.devices.get(id);
    if (!dev) throw new Error(`unknown device ${id}`);
    return dev;
  }

  private log(line: string): void {
    this.opts.log?.(`[stub] ${line}`);
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
