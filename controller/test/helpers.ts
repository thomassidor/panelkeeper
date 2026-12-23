import { FakeAgent, type FakeAgentOptions } from '@panelkeeper/simulator';
import { buildController, type Controller } from '../src/app.ts';
import { argon2, createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { hashPassword } from 'keeperkit/auth';
import { encodeUpdateHeader, formatPublicKey, type UpdateHeader } from '@panelkeeper/protocol';
import type { DetectionOptions } from '../src/detection.ts';
import type { Settings } from '../src/settings.ts';

export const ADMIN_PASSWORD = 'correct horse battery';

export interface TestEnv {
  c: Controller;
  url: string;
  apiToken: string;
  agents: FakeAgent[];
  api(
    path: string,
    init?: RequestInit & { json?: unknown; token?: string | null },
  ): Promise<Response>;
  enrollToken(platform?: 'linux' | 'android', maxUses?: number): Promise<string>;
  /** Logs the admin in: pass the result to api() to call as the admin. */
  admin(): Promise<{ token: null; headers: Record<string, string> }>;
  agent(index: number, opts?: Partial<FakeAgentOptions>): FakeAgent;
  /** An agent that is enrolled, online and has its config. */
  started(index?: number, opts?: Partial<FakeAgentOptions>): Promise<FakeAgent>;
  close(): Promise<void>;
}

/** Boots a controller on a random port with an in-memory database and fast protocol timings. */
export async function startEnv(
  overrides: Partial<Settings> = {},
  opts: { detection?: DetectionOptions; now?: () => number } = {},
): Promise<TestEnv> {
  const settings: Settings = {
    publicUrl: 'http://127.0.0.1',
    port: 0,
    host: '127.0.0.1',
    rtspPort: null,
    rtspAllow: [],
    adminPasswordHash: await hashPassword(ADMIN_PASSWORD),
    allowInsecureHttp: true,
    trustProxy: false,
    logLevel: 'silent',
    dataDir: ':memory:',
    defaultTimezone: 'Europe/Berlin',
    defaultLocation: { latitude: 52.5, longitude: 13.4 },
    artifactPublicKey: 'ed25519:' + Buffer.alloc(32).toString('base64'),
    tabletToolImage: 'panelkeeper:tablets',
    timing: {
      pingIntervalMs: 100,
      offlineAfterMs: 400,
      helloTimeoutMs: 500,
      streamKeepaliveIntervalMs: 100,
      streamIdleStopMs: 200,
      videoStallMs: 2_000,
      cameraStallMs: 5_000,
      snapshotCacheMs: 2_000,
      updateTimeoutMs: 5_000,
    },
    ...overrides,
  };
  const c = buildController(settings, { logger: false, ...opts });
  const url = await c.listen();
  settings.publicUrl = url; // devices learn the real port from enrollment
  const { token: apiToken } = c.devices.createApiToken('tests');
  const agents: FakeAgent[] = [];

  const env: TestEnv = {
    c,
    url,
    apiToken,
    agents,
    api(path, init = {}) {
      const headers = new Headers(init.headers);
      const token = init.token === undefined ? apiToken : init.token;
      if (token) headers.set('authorization', `Bearer ${token}`);
      let body = init.body;
      if (init.json !== undefined) {
        headers.set('content-type', 'application/json');
        body = JSON.stringify(init.json);
      }
      return fetch(url + path, { ...init, headers, body });
    },
    async enrollToken(platform = 'linux', maxUses = 1) {
      const res = await env.api('/api/v1/enrollment-tokens', {
        method: 'POST',
        json: { label: 'test', platform, maxUses },
      });
      if (res.status !== 200) throw new Error(`token: ${res.status} ${await res.text()}`);
      return ((await res.json()) as { token: string }).token;
    },
    async admin() {
      const res = await fetch(`${url}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ password: ADMIN_PASSWORD }).toString(),
      });
      const cookie = res.headers.get('set-cookie')?.split(';')[0];
      if (!cookie) throw new Error(`login: ${res.status}`);
      return { token: null, headers: { cookie, origin: url } };
    },
    agent(index, opts = {}) {
      const a = new FakeAgent({
        controllerUrl: url,
        name: `sim-${index}`,
        index,
        timing: {
          statePatchDebounceMs: 10,
          streamKeepaliveTimeoutMs: 1_000,
          backoffInitialMs: 50,
          rebootDowntimeMs: 100,
        },
        ...opts,
      });
      agents.push(a);
      return a;
    },
    async started(index = 1, opts = {}) {
      const a = env.agent(index, {
        enrollmentToken: await env.enrollToken(opts.platform),
        ...opts,
      });
      await startAgent(a);
      return a;
    },
    async close() {
      await Promise.all(agents.map((a) => a.stop()));
      await c.close();
    },
  };
  return env;
}

/** Starts an agent and waits until it has its config. */
export async function startAgent(a: FakeAgent): Promise<void> {
  const ready = new Promise((r) => a.once('config', r));
  await a.start();
  await ready;
}

const updateKey = generateKeyPairSync('ed25519');
/** The key {@link signedUpdate} signs with, as `PK_ARTIFACT_PUBLIC_KEY` has it. */
export const artifactPublicKey = formatPublicKey(updateKey.publicKey);

/** A signed update file; `over` sets the platform, or replaces other header fields afterwards. */
export function signedUpdate(
  version: string,
  over: Partial<UpdateHeader> = {},
  data: Buffer = Buffer.from(`agent ${version}`),
): Buffer {
  const digest = createHash('sha256').update(data).digest();
  const header = encodeUpdateHeader({
    panelkeeper: 1,
    platform: 'linux',
    version,
    size: data.length,
    sha256: digest.toString('hex'),
    signature: sign(null, digest, updateKey.privateKey).toString('base64'),
    ...over,
  });
  return Buffer.concat([header, data]);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until it returns truthy or the timeout passes. */
export async function until<T>(
  fn: () => T | Promise<T>,
  timeoutMs = 3000,
  what = 'condition',
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Reads a streaming response until `count` MJPEG parts arrived; returns their JPEG bodies. */
export async function readMjpegFrames(
  res: Response,
  count: number,
  timeoutMs = 3000,
): Promise<Buffer[]> {
  const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const frames: Buffer[] = [];
  let buf = Buffer.alloc(0);
  const deadline = Date.now() + timeoutMs;
  while (frames.length < count) {
    if (Date.now() > deadline) throw new Error('timed out reading MJPEG');
    const { value, done } = await reader.read();
    if (done) break;
    buf = Buffer.concat([buf, Buffer.from(value)]);
    for (;;) {
      const m = /Content-Length: (\d+)\r\n\r\n/.exec(buf.toString('latin1'));
      if (!m) break;
      const start = m.index + m[0].length;
      const len = Number(m[1]);
      if (buf.length < start + len) break;
      frames.push(buf.subarray(start, start + len));
      buf = buf.subarray(start + len);
    }
  }
  return frames;
}

/** Collects Server-Sent Events from a streaming response. */
export function sseReader(res: Response) {
  const events: { id?: string; event: string; data: Record<string, unknown> }[] = [];
  const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  let text = '';
  let stopped = false;
  void (async () => {
    while (!stopped) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done || !value) return;
      text += Buffer.from(value).toString('utf8');
      let idx: number;
      while ((idx = text.indexOf('\n\n')) >= 0) {
        const block = text.slice(0, idx);
        text = text.slice(idx + 2);
        const e: { id?: string; event: string; data: Record<string, unknown> } = {
          event: 'message',
          data: {},
        };
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) e.id = line.slice(4);
          else if (line.startsWith('event: ')) e.event = line.slice(7);
          else if (line.startsWith('data: '))
            e.data = JSON.parse(line.slice(6)) as Record<string, unknown>;
        }
        if (!block.startsWith(':')) events.push(e);
      }
    }
  })();
  return {
    events,
    stop() {
      stopped = true;
      void reader.cancel().catch(() => undefined);
    },
  };
}

/** An argon2id PHC string, as releases before keeperkit stored passwords and device secrets. */
export function argon2Hash(secret: string): Promise<string> {
  const salt = randomBytes(16);
  const p = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 };
  const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
  const head = `$argon2id$v=19$m=${p.memory},t=${p.passes},p=${p.parallelism}`;
  return new Promise((resolve, reject) =>
    argon2('argon2id', { message: secret, nonce: salt, ...p }, (err, key) =>
      err ? reject(err) : resolve(`${head}$${b64(salt)}$${b64(key)}`),
    ),
  );
}
