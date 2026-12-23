import { isIP } from 'node:net';
import { Timing, isTimeZone, parsePublicKey } from '@panelkeeper/protocol';
import { CONTROLLER_VERSION } from './version.ts';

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
  /** `PK_ADMIN_PASSWORD_HASH`, which wins over a password chosen in the browser. Empty = chosen there (Decision 40). */
  adminPasswordHash: string;
  /** Allow plain-HTTP public URLs (development only). */
  allowInsecureHttp: boolean;
  /** Fastify's `trustProxy`: false, a number of proxy hops, or the proxies' addresses (Decision 34). */
  trustProxy: false | number | string;
  logLevel: string;
  /** Directory for the SQLite DB and other state. `:memory:` keeps everything in memory (tests). */
  dataDir: string;
  /** Timezone put in new devices' config. */
  defaultTimezone: string;
  /** Where new devices are, for brightness that follows the sun. */
  defaultLocation: { latitude: number; longitude: number } | null;
  /** `PK_ARTIFACT_PUBLIC_KEY`, which wins over the key the tablet tool sent. Empty = that one (Decision 20). */
  artifactPublicKey: string;
  /** The image of the tablet tool in the commands the admin page shows (Decision 41). */
  tabletToolImage: string;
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

/** Reads the settings. Throws one error that names everything that is wrong, a line for each. */
export function settingsFromEnv(env: NodeJS.ProcessEnv = process.env): Settings {
  const problems: string[] = [];
  const read = <T>(parse: () => T, otherwise: T): T => {
    try {
      return parse();
    } catch (err) {
      problems.push((err as Error).message);
      return otherwise;
    }
  };
  const s: Settings = {
    publicUrl: (env.PK_PUBLIC_URL ?? '').replace(/\/+$/, ''),
    port: Number(env.PK_PORT ?? 8470),
    host: env.PK_HOST ?? '0.0.0.0',
    rtspPort: env.PK_RTSP_PORT ? Number(env.PK_RTSP_PORT) : null,
    rtspAllow: read(() => addressesFromEnv(env.PK_RTSP_ALLOW), []),
    adminPasswordHash: env.PK_ADMIN_PASSWORD_HASH ?? '',
    allowInsecureHttp: env.PK_ALLOW_INSECURE_HTTP === 'true',
    trustProxy: read(() => trustProxyFromEnv(env.PK_TRUST_PROXY), false),
    logLevel: env.PK_LOG_LEVEL ?? 'info',
    dataDir: env.PK_DATA_DIR ?? '/data',
    defaultTimezone: env.PK_TIMEZONE ?? 'UTC',
    defaultLocation: read(() => locationFromEnv(env.PK_LOCATION), null),
    artifactPublicKey: env.PK_ARTIFACT_PUBLIC_KEY ?? '',
    tabletToolImage:
      env.PK_TABLET_TOOL_IMAGE || `ghcr.io/thomassidor/panelkeeper:${CONTROLLER_VERSION}-tablets`,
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
  problems.push(...wrongSettings(s));
  if (problems.length) throw new Error(problems.join('\n'));
  return s;
}

/**
 * `true` means one proxy: the client is the address that proxy saw, the right-most entry of
 * `X-Forwarded-For`. Fastify's own `true` takes the left-most, which the client writes itself.
 */
function trustProxyFromEnv(value: string | undefined): false | number | string {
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

function wrongSettings(s: Settings): string[] {
  const wrong: string[] = [];
  const url = URL.parse(s.publicUrl);
  if (!s.publicUrl) {
    wrong.push(
      'PK_PUBLIC_URL is required: the address of this controller, e.g. https://panelkeeper.example.com',
    );
  } else if (!url || !/^https?:$/.test(url.protocol)) {
    const guess = URL.canParse(`https://${s.publicUrl}`) ? `https://${s.publicUrl}` : null;
    wrong.push(
      `PK_PUBLIC_URL must start with https://: ${s.publicUrl}${guess ? ` (did you mean ${guess}?)` : ''}`,
    );
  } else if (url.protocol === 'http:' && !s.allowInsecureHttp) {
    wrong.push(
      'PK_PUBLIC_URL is http://, and tablets only trust https:// (deploy/README.md, "HTTPS"). ' +
        'PK_ALLOW_INSECURE_HTTP=true allows it, for development only',
    );
  }
  if (s.artifactPublicKey && !parsePublicKey(s.artifactPublicKey)) {
    wrong.push(
      'PK_ARTIFACT_PUBLIC_KEY is not a public key (ed25519:<base64>). Leave the line out to let ' +
        'the tablet tool set it, or use the line `pnpm signing-key` prints (docs/updates.md)',
    );
  }
  if (!isTimeZone(s.defaultTimezone))
    wrong.push(`PK_TIMEZONE is not a time zone: ${s.defaultTimezone} (e.g. Europe/Berlin)`);
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) wrong.push('PK_PORT is invalid');
  const { rtspPort } = s;
  if (rtspPort !== null && (!Number.isInteger(rtspPort) || rtspPort < 1 || rtspPort > 65535))
    wrong.push('PK_RTSP_PORT is invalid');
  return wrong;
}

/** WebSocket URL devices connect to. */
export function agentWsUrl(s: Settings): string {
  return s.publicUrl.replace(/^http/, 'ws') + '/agent/ws';
}
