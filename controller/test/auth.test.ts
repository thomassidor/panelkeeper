// Authentication and connection edge cases: agent close codes, admin sessions, CSRF, token scopes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import WebSocket from 'ws';
import { CloseCode, PROTOCOL_VERSION } from '@panelkeeper/protocol';
import type { FastifyRequest } from 'fastify';
import { hashPassword } from 'keeperkit/auth';
import { Auth } from '../src/http/auth.ts';
import type { Settings } from '../src/settings.ts';
import type { Store } from '../src/store.ts';
import { ADMIN_PASSWORD, argon2Hash, startEnv, type TestEnv } from './helpers.ts';

let env: TestEnv;
/** The login limits' clock (keeperkit's sign-in limit), moved on by the tests. */
let clock = Date.now();
let creds: { deviceId: string; deviceSecret: string; wsUrl: string };

beforeAll(async () => {
  env = await startEnv({}, { now: () => clock });
  const token = await env.enrollToken('linux');
  const res = await fetch(`${env.url}/agent/enroll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enrollmentToken: token,
      platform: 'linux',
      hardware: { manufacturer: null, model: 'Test', serial: null },
      agentVersion: '0.0.0',
      name: 'raw',
    }),
  });
  expect(res.status).toBe(201);
  creds = (await res.json()) as typeof creds;
});
afterAll(async () => {
  await env.close();
});

const hello = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: PROTOCOL_VERSION,
    type: 'hello',
    ts: new Date().toISOString(),
    deviceId: creds.deviceId,
    agentVersion: '0.0.0',
    protocol: PROTOCOL_VERSION,
    platform: 'linux',
    capabilities: ['display.brightness'],
    display: { width: 800, height: 1280 },
    cameras: [],
    os: 'Test 1',
    ...over,
  });

/** Opens a socket, optionally sends one message, and resolves with the close code. */
function connect(auth: string | null, first?: string): Promise<{ code: number; ws: WebSocket }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(creds.wsUrl, auth ? { headers: { authorization: auth } } : {});
    ws.on('open', () => first && ws.send(first));
    ws.on('close', (code) => resolve({ code, ws }));
    ws.on('error', reject);
  });
}

describe('agent websocket', () => {
  it('rejects a wrong secret, an unknown device and a missing header with 4003', async () => {
    expect((await connect(`Bearer ${creds.deviceId}:wrong`, hello())).code).toBe(
      CloseCode.AuthFailed,
    );
    expect((await connect(`Bearer dev_nope:${creds.deviceSecret}`, hello())).code).toBe(
      CloseCode.AuthFailed,
    );
    expect((await connect(null, hello())).code).toBe(CloseCode.AuthFailed);
  });

  const auth = () => `Bearer ${creds.deviceId}:${creds.deviceSecret}`;

  it('closes with 4001 for a non-hello first message, a bad hello or no hello at all', async () => {
    expect(
      (await connect(auth(), JSON.stringify({ v: 1, type: 'state', ts: new Date().toISOString() })))
        .code,
    ).toBe(CloseCode.InvalidHello);
    expect((await connect(auth(), hello({ deviceId: 'dev_other' }))).code).toBe(
      CloseCode.InvalidHello,
    );
    expect((await connect(auth())).code).toBe(CloseCode.InvalidHello); // hello timeout (500 ms in tests)
  });

  it('closes with 4010 for an unsupported protocol version', async () => {
    expect((await connect(auth(), hello({ protocol: 999 }))).code).toBe(
      CloseCode.ProtocolUnsupported,
    );
    expect((await connect(auth(), hello({ v: 2, protocol: 2 }))).code).toBe(
      CloseCode.ProtocolUnsupported,
    );
  });

  /** Sends a raw upgrade request and resolves once the server has closed or we have reset it. */
  function rawUpgrade(target: string, authorization: string | null, reset: boolean) {
    const { port } = new URL(env.url);
    return new Promise<void>((resolve) => {
      const socket = net.connect(Number(port), '127.0.0.1', () => {
        socket.write(
          `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
            (authorization ? `Authorization: ${authorization}\r\n` : '') +
            '\r\n',
          () => {
            if (!reset) return;
            // Long enough for the server to read the request, short enough to beat argon2.
            setTimeout(() => {
              socket.resetAndDestroy();
              resolve();
            }, 5);
          },
        );
      });
      socket.on('error', () => resolve());
      socket.on('close', () => resolve());
    });
  }

  it('survives an upgrade request whose URL does not parse', async () => {
    await rawUpgrade('http://[/agent/ws', null, false);
    expect((await fetch(`${env.url}/healthz`)).status).toBe(200);
  });

  it('survives a device resetting the connection while its secret is being checked', async () => {
    await rawUpgrade('/agent/ws', `Bearer ${creds.deviceId}:not-the-secret`, true);
    await new Promise((r) => setTimeout(r, 300)); // let the secret check finish
    expect((await fetch(`${env.url}/healthz`)).status).toBe(200);
  });

  it('closes with 4003 when the panel was removed before its hello arrived', async () => {
    const token = await env.enrollToken('linux');
    const enrolled = await fetch(`${env.url}/agent/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentToken: token,
        platform: 'linux',
        hardware: { manufacturer: null, model: 'Test', serial: null },
        agentVersion: '0.0.0',
        name: 'removed',
      }),
    });
    const other = (await enrolled.json()) as typeof creds;
    const admin = await env.admin(); // before connecting: a login takes as long as the hello may
    const ws = new WebSocket(other.wsUrl, {
      headers: { authorization: `Bearer ${other.deviceId}:${other.deviceSecret}` },
    });
    const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
    await new Promise((r) => ws.on('open', r));
    const removed = await env.api(`/api/v1/devices/${other.deviceId}`, {
      method: 'DELETE',
      ...admin,
    });
    expect(removed.status).toBe(204);
    ws.send(hello({ deviceId: other.deviceId }));
    expect(await closed).toBe(CloseCode.AuthFailed);
    expect(env.c.hub.isOnline(other.deviceId)).toBe(false);
  });

  it('replaces an older connection with 4009 and sends config to the new one', async () => {
    const first = new WebSocket(creds.wsUrl, { headers: { authorization: auth() } });
    const firstClosed = new Promise<number>((r) => first.on('close', (code) => r(code)));
    await new Promise((r) => first.on('message', r).on('open', () => first.send(hello())));

    const second = new WebSocket(creds.wsUrl, { headers: { authorization: auth() } });
    const config = new Promise<{ type: string; configVersion: number }>((r) =>
      second.on('message', (d) =>
        r(JSON.parse((d as Buffer).toString()) as { type: string; configVersion: number }),
      ),
    );
    second.on('open', () => second.send(hello()));
    expect(await firstClosed).toBe(CloseCode.Replaced);
    expect(await config).toMatchObject({ type: 'config', configVersion: 1 });
    expect(env.c.hub.isOnline(creds.deviceId)).toBe(true);
    second.close();
  });
});

describe('enrollment', () => {
  const enroll = (token: string, platform = 'linux') =>
    fetch(`${env.url}/agent/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentToken: token,
        platform,
        hardware: { manufacturer: null, model: null, serial: null },
        agentVersion: '0',
      }),
    });

  it('refuses unknown tokens, the wrong platform, used tokens and malformed bodies', async () => {
    expect((await enroll('pk_enr_nope')).status).toBe(401);
    const android = await env.enrollToken('android');
    expect((await enroll(android, 'linux')).status).toBe(401);
    const once = await env.enrollToken('linux');
    expect((await enroll(once)).status).toBe(201);
    expect((await enroll(once)).status).toBe(410);
    const bad = await fetch(`${env.url}/agent/enroll`, {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('deletes a token: gone from the list, unusable, and audited', async () => {
    type Listed = { id: string; label: string; useCount: number; maxUses: number };
    const list = async () =>
      ((await (await env.api('/api/v1/enrollment-tokens')).json()) as { tokens: Listed[] }).tokens;
    const created = (await (
      await env.api('/api/v1/enrollment-tokens', {
        method: 'POST',
        json: { label: 'Leaked', platform: 'linux', maxUses: 3 },
      })
    ).json()) as { id: string; token: string };
    expect(created.id).toMatch(/^\d+$/);
    expect(created.id).not.toContain(created.token.slice(7));
    expect((await list()).find((t) => t.label === 'Leaked')?.id).toBe(created.id);

    const del = await env.api(`/api/v1/enrollment-tokens/${created.id}`, { method: 'DELETE' });
    expect(del.status).toBe(204);
    expect((await list()).some((t) => t.id === created.id)).toBe(false);
    expect((await enroll(created.token)).status).toBe(401);
    expect(
      (await env.api(`/api/v1/enrollment-tokens/${created.id}`, { method: 'DELETE' })).status,
    ).toBe(404);
    expect(env.c.store.listAudit()).toContainEqual(
      expect.objectContaining({
        action: 'enrollment-token.delete',
        params: expect.objectContaining({ label: 'Leaked' }) as unknown,
      }),
    );
  });

  it('returns Linux installer values and an Android QR without storing the Wi-Fi password', async () => {
    const linux = (await (
      await env.api('/api/v1/enrollment-tokens', {
        method: 'POST',
        json: { label: 'Kitchen', platform: 'linux' },
      })
    ).json()) as { linux: Record<string, string> };
    expect(linux.linux).toMatchObject({ PK_CONTROLLER_URL: env.url, PK_DEVICE_NAME: 'Kitchen' });

    const android = (await (
      await env.api('/api/v1/enrollment-tokens', {
        method: 'POST',
        json: {
          label: 'Hall',
          platform: 'android',
          wifi: { ssid: 'Example-IoT', password: 'hunter2hunter2' },
        },
      })
    ).json()) as {
      androidQr: { payload: Record<string, unknown>; png: string; warnings: string[] };
    };
    expect(android.androidQr.payload['android.app.extra.PROVISIONING_WIFI_SSID']).toBe(
      'Example-IoT',
    );
    expect(Buffer.from(android.androidQr.png, 'base64').subarray(1, 4).toString()).toBe('PNG');
    expect(android.androidQr.warnings.join(' ')).toMatch(/No Android app/);
    const dump = JSON.stringify(env.c.store.db.prepare('SELECT * FROM tokens').all());
    const audit = JSON.stringify(env.c.store.listAudit());
    expect(dump + audit).not.toContain('hunter2');
  });
});

describe('behind a proxy', () => {
  it('takes the address the proxy saw, not one the client wrote', async () => {
    const proxied = await startEnv({ trustProxy: 1 });
    try {
      await fetch(`${proxied.url}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': '203.0.113.66, 198.51.100.7',
        },
        body: 'password=wrong',
      });
      const failed = proxied.c.store.listAudit().find((e) => e.action === 'login.failed');
      expect(failed?.params).toEqual({ ip: '198.51.100.7' });
    } finally {
      await proxied.close();
    }
  });
});

describe('login limit behind a proxy', () => {
  it("counts each visitor's wrong passwords, not the proxy's", async () => {
    const proxied = await startEnv({ trustProxy: 1 });
    const login = (forwardedFor: string, password: string) =>
      fetch(`${proxied.url}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': forwardedFor,
        },
        body: new URLSearchParams({ password }).toString(),
      });
    try {
      const wrong = await login('198.51.100.7', 'wrong');
      expect(wrong.headers.get('location')).toBe('/login?failed=1');
      expect(wrong.headers.getSetCookie()).toEqual([]);
      // An address the visitor writes in front of their own changes nothing.
      const again = await login('203.0.113.66, 198.51.100.7', ADMIN_PASSWORD);
      expect(again.headers.get('location')).toMatch(/failed=wait/);

      const other = await login('198.51.100.8', ADMIN_PASSWORD);
      expect(other.headers.get('location')).toBe('/');
      const names = other.headers.getSetCookie().map((c) => c.split('=')[0]);
      expect(names).toEqual(['pk_session', 'pk_known']);
    } finally {
      await proxied.close();
    }
  });
});

describe('event stream', () => {
  it('hangs up on a reader that stopped reading', async () => {
    const { port } = new URL(env.url);
    const socket = net.connect(Number(port), '127.0.0.1');
    await new Promise((r) => socket.on('connect', r));
    socket.on('error', () => undefined);
    socket.write(
      `GET /api/v1/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${env.apiToken}\r\n\r\n`,
    );
    socket.pause(); // and never read
    await new Promise((r) => setTimeout(r, 100));
    expect(env.c.streams.size).toBe(1);
    const big = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 2000 && env.c.streams.size > 0; i++) {
      env.c.bus.publish({
        type: 'device.event',
        deviceId: 'dev_x',
        data: { event: 'log', data: big },
      });
      if (i % 50 === 0) await new Promise((r) => setTimeout(r, 10));
    }
    expect(env.c.streams.size).toBe(0);
    socket.destroy();
  });

  /** Opens the event stream and resolves once the controller has hung up on it. */
  async function openEvents(headers: Record<string, string>) {
    const res = await fetch(`${env.url}/api/v1/events`, { headers });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    return (async () => {
      try {
        while (!(await reader.read()).done);
      } catch {
        // a reset is an end too
      }
    })();
  }

  it('keeps the clock the admin sets, and lets nothing else set it', async () => {
    const clock = async () =>
      ((await (await env.api('/api/v1/info')).json()) as { clock: string }).clock;
    expect(await clock()).toBe('auto');
    const admin = await env.admin();
    const set = async (value: unknown, as = {}) =>
      (await env.api('/api/v1/settings', { ...as, method: 'PATCH', json: { clock: value } }))
        .status;
    expect(await set('12h')).toBe(403);
    expect(await set('12h', admin)).toBe(200);
    expect(await clock()).toBe('12h');
    expect(await set('25h', admin)).toBe(400);
    expect(await clock()).toBe('12h');
  });

  it('ends when the API token that opened it is revoked', async () => {
    const admin = await env.admin();
    const created = await env.api('/api/v1/api-tokens', {
      ...admin,
      method: 'POST',
      json: { name: 'short-lived' },
    });
    const { token, id } = (await created.json()) as { token: string; id: string };
    const ended = openEvents({ authorization: `Bearer ${token}` });
    const kept = openEvents({ authorization: `Bearer ${env.apiToken}` });
    let keptEnded = false;
    void kept.then(() => (keptEnded = true));
    await new Promise((r) => setTimeout(r, 50));
    await env.api(`/api/v1/api-tokens/${id}`, { ...admin, method: 'DELETE' });
    await ended;
    expect(keptEnded).toBe(false);
  });

  it('ends when the admin session that opened it logs out', async () => {
    const { headers } = await env.admin();
    const ended = openEvents(headers);
    await new Promise((r) => setTimeout(r, 50));
    await fetch(`${env.url}/logout`, { method: 'POST', redirect: 'manual', headers });
    await ended;
  });
});

describe('API auth', () => {
  it('requires credentials and rejects bad tokens', async () => {
    expect((await env.api('/api/v1/devices', { token: null })).status).toBe(401);
    expect((await env.api('/api/v1/devices', { token: 'pk_api_nope' })).status).toBe(401);
  });

  it('lets a session through an Authorization header that is not an API token', async () => {
    // A reverse proxy with HTTP Basic auth makes the browser send its own header every time.
    const { headers } = await env.admin();
    const res = await env.api('/api/v1/devices', {
      token: null,
      headers: { ...headers, authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(res.status).toBe(200);
  });

  it('keeps API token management for the admin session', async () => {
    const res = await env.api('/api/v1/api-tokens', { method: 'POST', json: { name: 'x' } });
    expect(res.status).toBe(403);
  });

  it('logs the admin in with a SameSite cookie and enforces same-origin on changes', async () => {
    const bad = await fetch(`${env.url}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=wrong',
    });
    expect(bad.headers.get('set-cookie')).toBeNull();
    clock += 1000; // the wait after a wrong password

    const login = await fetch(`${env.url}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: ADMIN_PASSWORD }).toString(),
    });
    expect(login.status).toBe(303);
    const cookie = login.headers.get('set-cookie')!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const session = cookie.split(';')[0]!;

    expect(
      (await env.api('/api/v1/devices', { token: null, headers: { cookie: session } })).status,
    ).toBe(200);
    const crossSite = await env.api('/api/v1/api-tokens', {
      token: null,
      method: 'POST',
      json: { name: 'evil' },
      headers: { cookie: session, origin: 'https://evil.example' },
    });
    expect(crossSite.status).toBe(403);
    const created = await env.api('/api/v1/api-tokens', {
      token: null,
      method: 'POST',
      json: { name: 'homey' },
      headers: { cookie: session, origin: env.url },
    });
    expect(created.status).toBe(200);
    const { token, id } = (await created.json()) as { token: string; id: string };
    expect((await env.api('/api/v1/devices', { token })).status).toBe(200);

    const revoked = await env.api(`/api/v1/api-tokens/${id}`, {
      token: null,
      method: 'DELETE',
      headers: { cookie: session, origin: env.url },
    });
    expect(revoked.status).toBe(204);
    expect((await env.api('/api/v1/devices', { token })).status).toBe(401);
  });
});

describe('admin login', () => {
  const auth = async (hash?: string) =>
    new Auth(
      {} as Store,
      {
        adminPasswordHash: hash ?? (await hashPassword('the right one')),
        publicUrl: 'http://pk.test',
        trustProxy: false,
      } as Settings,
      { now: () => clock },
    );
  const from = (ip: string, cookie?: string) =>
    ({
      raw: { headers: cookie ? { cookie } : {}, socket: { remoteAddress: ip } },
    }) as unknown as FastifyRequest;
  /** A hash that is quick to check, for tests with many tries. */
  const quickHash = () => hashPassword('the right one', { N: 1024, r: 8, p: 1 });
  /** Logs in, and gives the cookie that makes the browser known. */
  const knownCookie = async (a: Auth, ip: string) => {
    const result = await a.login(from(ip), 'the right one');
    if (!('cookies' in result)) throw new Error(`login: ${result.failed}`);
    expect(result.cookies).toHaveLength(2);
    expect(result.cookies[1]).toMatch(/^pk_known=.*; HttpOnly; SameSite=Strict; Max-Age=31536000$/);
    return result.cookies[1]!.split(';')[0]!;
  };

  it('makes an address wait longer after each wrong password, and forgets it after the right one', async () => {
    const a = await auth();
    expect(await a.login(from('10.0.0.1'), 'guess 1')).toEqual({ failed: 'wrong' });
    expect(await a.login(from('10.0.0.1'), 'guess 2')).toEqual({ failed: 'wait', seconds: 1 });
    expect(await a.login(from('10.0.0.2'), 'the right one')).toHaveProperty('cookies');
    clock += 1000;
    expect(await a.login(from('10.0.0.1'), 'guess 2')).toEqual({ failed: 'wrong' });
    expect(await a.login(from('10.0.0.1'), 'guess 3')).toEqual({ failed: 'wait', seconds: 2 });
    clock += 2000;
    expect(await a.login(from('10.0.0.1'), 'the right one')).toHaveProperty('cookies');
    expect(await a.login(from('10.0.0.1'), 'guess 4')).toEqual({ failed: 'wrong' });
    expect(await a.login(from('10.0.0.1'), 'guess 5')).toEqual({ failed: 'wait', seconds: 1 });
  });

  it('slows guesses from many addresses, but not a browser or address that logged in before', async () => {
    const a = await auth(await quickHash());
    const known = await knownCookie(a, '10.0.4.1');
    for (let i = 0; i < 20; i++)
      expect(await a.login(from(`10.0.5.${i}`), 'guess')).toEqual({ failed: 'wrong' });

    expect(await a.login(from('10.0.6.1'), 'guess')).toEqual({ failed: 'wait', seconds: 30 });
    expect(await a.login(from('10.0.6.2'), 'the right one')).toEqual({
      failed: 'wait',
      seconds: 30,
    });
    expect(await a.login(from('10.0.6.3', known), 'the right one')).toHaveProperty('cookies');
    expect(await a.login(from('10.0.4.1'), 'the right one')).toHaveProperty('cookies');
    const forged = known.replace(/.$/, (c) => (c === 'A' ? 'Q' : 'A'));
    expect(await a.login(from('10.0.6.4', forged), 'the right one')).toHaveProperty(
      'failed',
      'wait',
    );

    clock += 30_000; // slowed, never locked
    expect(await a.login(from('10.0.6.2'), 'the right one')).toHaveProperty('cookies');
  });

  it('knows a browser after a restart, until the password changes', async () => {
    const hash = await quickHash();
    const known = await knownCookie(await auth(hash), '10.0.4.1');
    for (const [adminHash, outcome] of [
      [hash, 'cookies'],
      [await quickHash(), 'failed'],
    ] as const) {
      const a = await auth(adminHash);
      for (let i = 0; i < 20; i++) await a.login(from(`10.0.5.${i}`), 'guess');
      expect(await a.login(from('10.0.6.1', known), 'the right one')).toHaveProperty(outcome);
    }
  });

  it('refuses logins beyond the cap outright', async () => {
    const a = await auth(await quickHash());
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => a.login(from(`10.0.1.${i}`), 'guess')),
    );
    expect(results.filter((r) => 'failed' in r && r.failed === 'busy')).toHaveLength(2);
    expect(await a.login(from('10.0.2.1'), 'the right one')).toHaveProperty('cookies');
  });

  it("doesn't let one address fill the cap and lock the admin out", async () => {
    const a = await auth();
    const attacker = Array.from({ length: 10 }, () => a.login(from('10.6.6.6'), 'guess'));
    const admin = a.login(from('10.0.0.1'), 'the right one');
    const results = await Promise.all(attacker);
    expect(results.filter((r) => 'failed' in r && r.failed === 'busy')).toHaveLength(8);
    expect(await admin).toHaveProperty('cookies');
  });

  it('still reads a scrypt hash an earlier release made, and makes stronger ones', async () => {
    const a = await auth(await hashPassword('the right one', { N: 32768, r: 8, p: 1 }));
    expect(a.legacyHash).toBe(false);
    expect(await a.login(from('10.0.3.1'), 'the right one')).toHaveProperty('cookies');
    expect(await a.login(from('10.0.3.2'), 'wrong')).toEqual({ failed: 'wrong' });
    expect(await hashPassword('the right one')).toMatch(/^scrypt:32768:8:3:/);
  });

  it('still reads an argon2 hash an earlier release made', async () => {
    const a = await auth(await argon2Hash('the right one'));
    expect(a.legacyHash).toBe(true);
    expect(await a.login(from('10.0.3.1'), 'the right one')).toHaveProperty('cookies');
    expect(await a.login(from('10.0.3.2'), 'wrong')).toEqual({ failed: 'wrong' });
  });

  it('tells the browser when logins are busy, or how long to wait', async () => {
    const busy = await fetch(`${env.url}/login?failed=busy`);
    expect(await busy.text()).toContain('Too many login attempts');
    const wait = await fetch(`${env.url}/login?failed=wait&s=4`);
    expect(await wait.text()).toContain('Try again in 4 seconds');
  });
});

describe('remote commands', () => {
  it('can be turned on and sent only by the admin, not with an API token', async () => {
    const config = `/api/v1/devices/${creds.deviceId}/config`;
    const commands = `/api/v1/devices/${creds.deviceId}/commands`;
    const exec = { name: 'system.exec', params: { argv: ['id'] } };

    for (const key of ['execAllowed', 'execAsRoot']) {
      const res = await env.api(config, { method: 'PATCH', json: { linux: { [key]: true } } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'forbidden' } });
    }
    expect((await env.api(commands, { method: 'POST', json: exec })).status).toBe(403);

    const admin = await env.admin();
    const on = { linux: { execAllowed: true, execAsRoot: true } };
    expect((await env.api(config, { method: 'PATCH', json: on, ...admin })).status).toBe(200);
    expect((await env.api(commands, { method: 'POST', json: exec, ...admin })).status).not.toBe(
      403,
    );

    // A token may change other settings while they are on, and turn them off.
    const other = { linux: { chargeLimit: 90 } };
    expect((await env.api(config, { method: 'PATCH', json: other })).status).toBe(200);
    const off = { linux: { execAllowed: false, execAsRoot: false } };
    expect((await env.api(config, { method: 'PATCH', json: off })).status).toBe(200);
    const audit = env.c.store.listAudit().filter((e) => e.action === 'config.patch');
    expect(audit.map((e) => e.actor)).toEqual(['api:tests', 'api:tests', 'admin']); // newest first;
  });
});
