import { EventEmitter } from 'node:events';
import WebSocket, { type RawData } from 'ws';

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * A minimal Chrome DevTools Protocol client for one page target. Chrome listens on
 * 127.0.0.1:9222 only (see the kiosk unit). Emits each CDP event under its method name, plus
 * `close` when the connection drops (Chrome restarted or crashed).
 */
export class CdpClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  readonly endpoint: string;
  private readonly timeoutMs: number;

  /** `timeoutMs` bounds each step of connecting: listing targets, and the WebSocket handshake. */
  constructor(endpoint = 'http://127.0.0.1:9222', opts: { timeoutMs?: number } = {}) {
    super();
    this.endpoint = endpoint;
    this.timeoutMs = opts.timeoutMs ?? 5000;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Connects to the first page target. Throws if Chrome isn't up yet, or doesn't answer in time:
   * a Chrome that is still starting can take the handshake and never reply, and without the
   * timeout the caller would wait forever instead of trying again (docs/04 Decision 25).
   */
  async connect(): Promise<void> {
    const res = await fetch(`${this.endpoint}/json/list`, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const targets = (await res.json()) as { type: string; webSocketDebuggerUrl?: string }[];
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page) throw new Error('no page target');
    const ws = new WebSocket(page.webSocketDebuggerUrl!, {
      perMessageDeflate: false,
      handshakeTimeout: this.timeoutMs,
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    this.ws = ws;
    ws.on('message', (data) => this.onMessage(rawText(data)));
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('DevTools connection closed'));
      }
      this.pending.clear();
      this.emit('close');
    });
    ws.on('error', () => undefined); // 'close' follows
  }

  close(): void {
    this.ws?.close();
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
  ): Promise<T> {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('the kiosk browser is not running'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private onMessage(raw: string): void {
    let msg: {
      id?: number;
      result?: unknown;
      error?: { message: string };
      method?: string;
      params?: unknown;
    };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result ?? {});
    } else if (msg.method) {
      this.emit(msg.method, msg.params ?? {});
    }
  }
}

export function rawText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}
