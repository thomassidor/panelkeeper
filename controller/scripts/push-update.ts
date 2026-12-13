import { setTimeout as sleep } from 'node:timers/promises';
import { UPDATE_HEADER_MAX_BYTES, decodeUpdateHeader } from '@panelkeeper/protocol';

export interface Device {
  id: string;
  name: string;
  platform: string;
  online: boolean;
}
interface Artifact {
  id: string;
  platform: string;
  version: string;
}
interface Deployment {
  id: string;
  deviceId: string;
  status: string;
  error: string | null;
}

class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Platform = 'linux' | 'android';
const PLATFORMS: Platform[] = ['linux', 'android'];
const platformName = (p: string) => (p === 'android' ? 'Android' : 'Linux');

/**
 * Which platforms to build an update for, and which tablets of each to install it on (none named
 * means every one that is online). Without names, every platform with a tablet online, or those in
 * `only`; with names, the platforms of those tablets, online or not.
 */
export function choosePlatforms(
  devices: Device[],
  opts: { names?: string[]; only?: Platform[] } = {},
): { platform: Platform; names: string[] }[] {
  const { names = [], only = PLATFORMS } = opts;
  if (names.length) {
    const named = names.map((name) => {
      const found = devices.find((d) => d.name.toLowerCase() === name.toLowerCase());
      if (!found)
        throw new Error(
          `no tablet named "${name}" (there is ${devices.map((d) => d.name).join(', ')})`,
        );
      if (!only.includes(found.platform as Platform))
        throw new Error(`${found.name} is an ${platformName(found.platform)} tablet`);
      return found;
    });
    return PLATFORMS.map((platform) => ({
      platform,
      names: named.filter((d) => d.platform === platform).map((d) => d.name),
    })).filter((p) => p.names.length);
  }
  const chosen = only.filter((p) => devices.some((d) => d.platform === p && d.online));
  if (!chosen.length)
    throw new Error(
      `no ${only.length === 1 ? `${platformName(only[0]!)} tablet` : 'tablet'} is online`,
    );
  return chosen.map((platform) => ({ platform, names: [] }));
}

/** The controller's tablets, for choosePlatforms. */
export async function listDevices(controller: string, token: string): Promise<Device[]> {
  const res = await fetch(`${controller}/api/v1/devices`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 401) throw new ApiError(401, 'the controller refused the API token');
  if (!res.ok) throw new ApiError(res.status, `GET /devices: HTTP ${res.status}`);
  return ((await res.json()) as { devices: Device[] }).devices;
}

/** Builds of uncommitted changes (`release.ts --allow-dirty`): nobody goes back to those. */
const isTryOut = (version: string) => version.includes('-dirty');

/**
 * Uploads a signed update and installs it on the online tablets of its platform, or on those
 * named in `devices`. Returns whether it worked on all of them.
 */
export async function pushUpdate(opts: {
  controller: string;
  token: string;
  /** The contents of a `.pkupdate` file. */
  file: Buffer;
  devices?: string[];
  log: (line: string) => void;
  pollMs?: number;
  /** How long a tablet has to stay on the new version: it may still go back if its kiosk fails. */
  settleMs?: number;
  timeoutMs?: number;
}): Promise<boolean> {
  const { file, log, devices = [] } = opts;
  const { pollMs = 1_000, settleMs = 20_000, timeoutMs = 16 * 60_000 } = opts;

  const line = file.subarray(0, UPDATE_HEADER_MAX_BYTES).toString().split('\n')[0]!;
  const header = decodeUpdateHeader(line);
  if (!header) throw new Error('not an update file');

  const api = async <T>(method: string, path: string, body?: Buffer | object): Promise<T> => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(`${opts.controller}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${opts.token}`,
        ...(body ? { 'content-type': raw ? 'application/octet-stream' : 'application/json' } : {}),
      },
      body: raw ? new Uint8Array(body) : body && JSON.stringify(body),
    });
    if (res.status === 401) throw new ApiError(401, 'the controller refused the API token');
    if (!res.ok) {
      const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      const message = json?.error?.message ?? `HTTP ${res.status}`;
      throw new ApiError(res.status, `${method} ${path}: ${message}`);
    }
    return (res.status === 204 ? null : await res.json()) as T;
  };
  const artifacts = async () =>
    (await api<{ artifacts: Artifact[] }>('GET', '/artifacts')).artifacts;

  // Which tablets, before the slow part.
  const all = (await api<{ devices: Device[] }>('GET', '/devices')).devices.filter(
    (d) => d.platform === header.platform,
  );
  let targets = all.filter((d) => d.online);
  if (devices.length) {
    targets = devices.map((name) => {
      const found = all.find((d) => d.name.toLowerCase() === name.toLowerCase());
      if (found) return found;
      throw new Error(`no tablet named "${name}" (there is ${all.map((d) => d.name).join(', ')})`);
    });
  } else {
    for (const d of all) if (!d.online) log(`${d.name}: skipped (offline)`);
  }
  if (!targets.length) throw new Error(`no ${platformName(header.platform)} tablet is online`);

  log(`uploading ${header.version} (${Math.ceil(file.length / 1e6)} MB)`);
  let artifact: Artifact | undefined;
  try {
    artifact = await api<Artifact>('POST', '/artifacts', file);
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 409) throw err;
    artifact = (await artifacts()).find(
      (a) => a.platform === header.platform && a.version === header.version,
    );
    if (!artifact) throw err;
  }

  const created = await api<{ deployments: Deployment[] }>('POST', '/deployments', {
    artifactId: artifact.id,
    deviceIds: targets.map((d) => d.id),
  });
  const mine = new Set(created.deployments.map((d) => d.id));
  const nameOf = (d: Deployment) => targets.find((t) => t.id === d.deviceId)!.name;
  const says: Record<string, string> = {
    pending: 'waiting',
    sent: 'installing',
    done: 'connected',
  };

  const last = new Map<string, string>();
  const deadline = Date.now() + timeoutMs;
  let settledAt = 0;
  let current = created.deployments;
  for (;;) {
    try {
      const { deployments } = await api<{ deployments: Deployment[] }>('GET', '/deployments');
      current = deployments.filter((d) => mine.has(d.id));
    } catch (err) {
      // A controller that is restarting is no reason to give up.
      if (err instanceof ApiError && err.status < 500) throw err;
    }
    for (const d of current) {
      if (last.get(d.id) === d.status) continue;
      last.set(d.id, d.status);
      log(`${nameOf(d)}: ${says[d.status] ?? `${d.status}${d.error ? `: ${d.error}` : ''}`}`);
    }
    const busy = current.some((d) => d.status === 'pending' || d.status === 'sent');
    const done = current.some((d) => d.status === 'done');
    if (busy) settledAt = 0;
    else settledAt ||= Date.now();
    if (settledAt && (!done || Date.now() - settledAt >= settleMs)) break;
    if (Date.now() > deadline) {
      log('gave up waiting');
      break;
    }
    await sleep(pollMs);
  }

  if (isTryOut(header.version)) {
    for (const a of await artifacts()) {
      if (a.id === artifact.id || !isTryOut(a.version)) continue;
      await api('DELETE', `/artifacts/${a.id}`).catch(() => {}); // e.g. a tablet waits for it
    }
  }
  return current.every((d) => d.status === 'done');
}
