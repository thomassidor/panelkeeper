import { isIP } from 'node:net';
import { Timing, isTimeZone, parsePublicKey } from '@panelkeeper/protocol';

/** Controller settings, from `PK_*` environment variables (docs/03-controller.md §1). */
export interface Settings {
  /** Base URL devices and Homey use, e.g. https://panelkeeper.example.com */
  publicUrl: string;
  port: number;
  host: string;
  /** Where live video is served (RTSP); null turns it off. */
  rtspPort: number | null;
  /** The addresses and ranges (CIDR) that may connect to it; empty lets anyone (Decision 37). */
  rtspAllow: string[];
  /** The admin password's hash, from `hash-password` (Decision 25). Empty = admin UI login disabled. */
  adminPasswordHash: string;
  /** Allow plain-HTTP public URLs (development only). */
  allowInsecureHttp: boolean;
  /** Fastify's `trustProxy`: false, a number of proxy hops, or the proxies' addresses (Decision 34). */
  trustProxy: boolean | number | string;
  logLevel: string;
  /** Directory for the SQLite DB and other state. `:memory:` keeps everything in memory (tests). */
  dataDir: string;
  /** Timezone put in new devices' config. */
  defaultTimezone: string;
  /** Where new devices are, for brightness that follows the sun. */
  defaultLocation: { latitude: number; longitude: number } | null;
  /** Ed25519 public key updates must be signed for, `ed25519:<base64>`. */
  artifactPublicKey: string;
  /** Protocol timings; tests shorten these. */
  timing: {
    pingIntervalMs: number;
    offlineAfterMs: number;
    helloTimeoutMs: number;
    streamKeepaliveIntervalMs: number;
    streamIdleStopMs: number;
    /** How long a tablet that encodes video itself may send none. */
    videoStallMs: number;
    /** How long a camera stream may bring no picture. The first can take a tablet 20 s. */
    cameraStallMs: number;
    snapshotCacheMs: number;
    /** How long a device has to install an update and come back. */
    updateTimeoutMs: number;
  };
}

export function settingsFromEnv(env: NodeJS.ProcessEnv = process.env): Settings {
  const s: Settings = {
    publicUrl: (env.PK_PUBLIC_URL ?? '').replace(/\/+$/, ''),
    port: Number(env.PK_PORT ?? 8470),
    host: env.PK_HOST ?? '0.0.0.0',
    rtspPort: env.PK_RTSP_PORT ? Number(env.PK_RTSP_PORT) : null,
    rtspAllow: addressesFromEnv(env.PK_RTSP_ALLOW),
    adminPasswordHash: env.PK_ADMIN_PASSWORD_HASH ?? '',
    allowInsecureHttp: env.PK_ALLOW_INSECURE_HTTP === 'true',
    trustProxy: trustProxyFromEnv(env.PK_TRUST_PROXY),
    logLevel: env.PK_LOG_LEVEL ?? 'info',
    dataDir: env.PK_DATA_DIR ?? '/data',
    defaultTimezone: env.PK_TIMEZONE ?? 'UTC',
    defaultLocation: locationFromEnv(env.PK_LOCATION),
    artifactPublicKey: env.PK_ARTIFACT_PUBLIC_KEY ?? '',
    timing: {
      pingIntervalMs: Timing.pingIntervalMs,
      offlineAfterMs: Timing.offlineAfterMs,
      helloTimeoutMs: Timing.helloTimeoutMs,
      streamKeepaliveIntervalMs: Timing.streamKeepaliveIntervalMs,
      streamIdleStopMs: 5_000,
      videoStallMs: 8_000,
      cameraStallMs: 30_000,
      snapshotCacheMs: 2_000,
      updateTimeoutMs: 15 * 60_000,
    },
  };
  validateSettings(s);
  return s;
}

/**
 * `true` means one proxy: the client is the address that proxy saw, the right-most entry of
 * `X-Forwarded-For`. Fastify's own `true` takes the left-most, which the client writes itself.
 */
function trustProxyFromEnv(value: string | undefined): boolean | number | string {
  const v = (value ?? '').trim();
  if (v === '' || v === 'false') return false;
  if (v === 'true') return 1;
  if (/^\d+$/.test(v)) return Number(v);
  if (/^[0-9A-Fa-f.:/]+(\s*,\s*[0-9A-Fa-f.:/]+)*$/.test(v)) return v;
  throw new Error(
    `PK_TRUST_PROXY must be true, false, a number of proxies, or their addresses: ${v}`,
  );
}

/** `52.5, 13.4`: latitude and longitude in degrees, south and west negative. */
function locationFromEnv(value: string | undefined): Settings['defaultLocation'] {
  if (!value?.trim()) return null;
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(value);
  const [latitude, longitude] = [Number(m?.[1]), Number(m?.[2])];
  if (!m || Math.abs(latitude) > 90 || Math.abs(longitude) > 180)
    throw new Error(`PK_LOCATION must be a latitude and longitude, e.g. 52.5, 13.4: ${value}`);
  return { latitude, longitude };
}

/** `192.168.1.20, 10.0.0.0/8, fd00::/8`: IP addresses and CIDR ranges, no host names. */
function addressesFromEnv(value: string | undefined): string[] {
  const list = (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  for (const entry of list) {
    const [address = '', bits, ...rest] = entry.split('/');
    const family = isIP(address);
    const max = family === 6 ? 128 : 32;
    const ok =
      family !== 0 &&
      rest.length === 0 &&
      (bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= max));
    if (!ok)
      throw new Error(
        `PK_RTSP_ALLOW must list IP addresses or ranges, e.g. 192.168.1.20, 10.0.0.0/8: ${entry}`,
      );
  }
  return list;
}

function validateSettings(s: Settings): void {
  if (!s.publicUrl)
    throw new Error('PK_PUBLIC_URL is required, e.g. https://panelkeeper.example.com');
  const url = new URL(s.publicUrl);
  if (url.protocol === 'http:' && !s.allowInsecureHttp) {
    throw new Error(
      'PK_PUBLIC_URL is http://; set PK_ALLOW_INSECURE_HTTP=true to allow that (development only)',
    );
  }
  if (!parsePublicKey(s.artifactPublicKey)) {
    throw new Error(
      'PK_ARTIFACT_PUBLIC_KEY is required: the public key your updates are signed with, ' +
        'ed25519:<base64>. `pnpm signing-key` makes the key pair and prints it (docs/updates.md).',
    );
  }
  if (!isTimeZone(s.defaultTimezone))
    throw new Error(`PK_TIMEZONE is not a time zone: ${s.defaultTimezone} (e.g. Europe/Berlin)`);
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535)
    throw new Error('PK_PORT is invalid');
  const { rtspPort } = s;
  if (rtspPort !== null && (!Number.isInteger(rtspPort) || rtspPort < 1 || rtspPort > 65535))
    throw new Error('PK_RTSP_PORT is invalid');
}

/** WebSocket URL devices connect to. */
export function agentWsUrl(s: Settings): string {
  return s.publicUrl.replace(/^http/, 'ws') + '/agent/ws';
}
