import type { Translate } from './i18n.ts';

/** A tablet as `GET /api/v1/devices` describes it: what this app uses of it. */
export interface PanelInfo {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  capabilities: string[];
  cameras: { id: string; label: string }[];
  /** Whether its cameras can be watched live. Older controllers don't say. */
  video?: boolean;
  agentVersion?: string | null;
  /** When the controller last heard from it. */
  lastSeenAt?: string | null;
  state: PanelState | null;
}

/** Unknown values are null (docs/02-protocol.md §3). */
export interface PanelState {
  /** `lightLux` is left out by agents from before it. */
  screen?: { on?: boolean | null; brightness?: number | null; lightLux?: number | null };
  kiosk?: {
    url?: string | null;
    title?: string | null;
    loaded?: boolean | null;
    lastError?: string | null;
  };
  battery?: { level?: number | null; charging?: boolean | null; temperatureC?: number | null };
}

export interface PanelConfig {
  kiosk: { url: string };
  display: {
    brightness: number;
    schedule: { from: string; to: string; brightness: number }[];
    offMode: string;
  };
  /** Older controllers have none. */
  video?: { encoder: string };
  /** Nor this. */
  detection?: { cameraId: string | null; where: string; wakeScreen: boolean };
}

export interface Connection {
  url: string;
  token: string;
}

/**
 * Tidies up what was typed on the settings page; throws with what is wrong with it. Without a
 * token, the `saved` one is kept, but only for the address it was saved with.
 */
export function parseConnection(
  url: unknown,
  token: unknown,
  saved: { url: unknown; token: unknown } | null,
  t: Translate,
): Connection {
  const address = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
  let secret = typeof token === 'string' ? token.trim() : '';
  if (!address) throw new Error(t('error.noAddress'));
  if (!/^https?:\/\/[^/]/.test(address)) throw new Error(t('error.notHttp'));
  if (!secret && saved && typeof saved.token === 'string' && saved.token) {
    if (saved.url !== address) throw new Error(t('error.tokenAgain'));
    secret = saved.token;
  }
  if (!secret) throw new Error(t('error.noToken'));
  return { url: address, token: secret };
}

/** The controller answers, but doesn't take the API token: revoked, or of another controller. */
export class TokenRefused extends Error {}

/** The controller's REST API (docs/03-controller.md §3). Errors are fit to show in Homey. */
export class ControllerClient {
  private readonly connection: Connection;
  private readonly t: Translate;

  constructor(connection: Connection, t: Translate) {
    this.connection = connection;
    this.t = t;
  }

  async panels(): Promise<PanelInfo[]> {
    const res = await this.request('GET', '/devices');
    const body = (await res.json().catch(() => null)) as { devices?: PanelInfo[] } | null;
    if (!Array.isArray(body?.devices)) throw new Error(this.t('error.notController'));
    return body.devices;
  }

  async rename(id: string, name: string): Promise<void> {
    await this.json('PATCH', device(id), { name });
  }

  async config(id: string): Promise<PanelConfig> {
    return (await this.json<{ config: PanelConfig }>('GET', `${device(id)}/config`)).config;
  }

  async patchConfig(id: string, patch: object): Promise<void> {
    await this.json('PATCH', `${device(id)}/config`, patch);
  }

  async command(id: string, name: string, params: object = {}): Promise<void> {
    const r = await this.json<{ ok: boolean; error?: { message: string } }>(
      'POST',
      `${device(id)}/commands`,
      { name, params },
    );
    if (!r.ok) throw new Error(r.error?.message ?? this.t('error.refused'));
  }

  /** A JPEG of the screen or from a camera, taken now. */
  async picture(
    id: string,
    source: 'screen' | 'camera',
    cameraId?: string,
    maxWidth = 1280,
  ): Promise<Buffer> {
    const query = new URLSearchParams({
      maxWidth: String(maxWidth),
      ...(cameraId ? { cameraId } : {}),
    });
    const res = await this.request('GET', `${device(id)}/${source}.jpg?${query.toString()}`);
    return Buffer.from(await res.arrayBuffer());
  }

  /** The address of live video from a camera, good for a while. */
  async video(id: string, cameraId: string): Promise<string> {
    return (await this.json<{ url: string }>('POST', `${device(id)}/video`, { cameraId })).url;
  }

  /** The event stream. `signal` ends it. */
  events(lastEventId: string | null, signal: AbortSignal): Promise<Response> {
    return this.request('GET', '/events', undefined, signal, {
      accept: 'text/event-stream',
      ...(lastEventId ? { 'last-event-id': lastEventId } : {}),
    });
  }

  private async json<T>(method: string, path: string, body?: object): Promise<T> {
    return (await (await this.request(method, path, body)).json()) as T;
  }

  private async request(
    method: string,
    path: string,
    body?: object,
    signal: AbortSignal = AbortSignal.timeout(20_000),
    headers: Record<string, string> = {},
  ): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.connection.url}/api/v1${path}`, {
        method,
        signal,
        headers: {
          authorization: `Bearer ${this.connection.token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body && JSON.stringify(body),
      });
    } catch (err) {
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(this.t('error.unreachable', { reason }), { cause: err });
    }
    if (res.ok) return res;
    if (res.status === 401) throw new TokenRefused(this.t('error.tokenRefused'));
    const error = (await res.json().catch(() => null)) as { error?: ApiError } | null;
    if (error?.error?.code === 'device_offline') throw new Error(this.t('error.offline'));
    throw new Error(error?.error?.message ?? this.t('error.status', { status: res.status }));
  }
}

/** A panel's address in the API. */
const device = (id: string) => `/devices/${encodeURIComponent(id)}`;

interface ApiError {
  code?: string;
  message?: string;
}
