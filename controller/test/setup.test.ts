import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkAddress } from '../src/address-check.ts';
import { artifactPublicKey, signedUpdate, startEnv, type TestEnv } from './helpers.ts';

let env: TestEnv;
const dirs: string[] = [];
afterEach(async () => {
  await env.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-setup-'));
  dirs.push(dir);
  return dir;
};
const post = (path: string, form: Record<string, string>, cookie = '') =>
  fetch(env.url + path, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams(form).toString(),
  });
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const PASSWORD = 'chosen in the browser';

describe('the first admin password (Decision 40)', () => {
  const setUp = (code: string, password = PASSWORD, again = password) =>
    post('/setup', { code, password, again });

  it('is chosen with the code from the log, once, and lasts', async () => {
    const dataDir = tempDir();
    env = await startEnv({ adminPasswordHash: '', dataDir });
    const code = env.c.auth.setupCode!;
    expect(code).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    const form = await (await fetch(`${env.url}/login`)).text();
    expect(form).toContain('action="/setup"');
    expect(form).not.toContain(code);

    // Typed with capitals and spaces, as people do.
    const done = await setUp(code.toUpperCase().replaceAll('-', ' '));
    expect([done.status, done.headers.get('location')]).toEqual([303, '/']);
    const cookie = cookieOf(done);
    expect((await env.api('/api/v1/info', { token: null, headers: { cookie } })).status).toBe(200);
    expect(await (await fetch(`${env.url}/login`)).text()).toContain('action="/login"');

    // The code is spent, for whoever reads the log later.
    const late = await setUp(code, 'somebody else was here');
    expect(late.headers.get('location')).toBe('/login');
    expect(late.headers.get('set-cookie')).toBeNull();

    await env.close();
    env = await startEnv({ adminPasswordHash: '', dataDir });
    expect(env.c.auth.setupCode).toBeNull();
    expect((await post('/login', { password: PASSWORD })).headers.get('location')).toBe('/');
    // Several password hashes, which are slow on purpose.
  }, 20_000);

  it('is not given to someone without the code, who must wait longer each time', async () => {
    env = await startEnv({ adminPasswordHash: '' });
    expect((await setUp('aaaa-bbbb-cccc')).status).toBe(403);
    const wait = await setUp(env.c.auth.setupCode!);
    expect(wait.status).toBe(429);
    expect(env.c.auth.setupCode).not.toBeNull();
    // Nor does anything else let them in.
    expect((await post('/login', { password: '' })).headers.get('set-cookie')).toBeNull();
    expect((await post('/login', { password: 'x' })).headers.get('set-cookie')).toBeNull();
  });

  it('goes to only one of two who choose it at once', async () => {
    env = await startEnv({ adminPasswordHash: '' });
    const code = env.c.auth.setupCode!;
    const both = await Promise.all([setUp(code), setUp(code, 'another password')]);
    expect(both.filter((r) => r.headers.get('set-cookie'))).toHaveLength(1);
  });

  it('must be long enough and typed twice alike; the code stays filled in', async () => {
    env = await startEnv({ adminPasswordHash: '' });
    const code = env.c.auth.setupCode!;
    const short = await setUp(code, 'short');
    expect(short.status).toBe(400);
    expect(await short.text()).toContain(`value="${code}"`);
    expect((await setUp(code, PASSWORD, 'chosen in the browsre')).status).toBe(400);
    expect((await setUp(code)).status).toBe(303);
  });

  it('is asked for when the hash in the settings is the example’s', async () => {
    env = await startEnv({ adminPasswordHash: 'scrypt:32768:8:3:...:...' });
    expect(env.c.auth.setupCode).not.toBeNull();
  });

  it('is not asked for with a hash in the settings, which can’t be changed here', async () => {
    env = await startEnv();
    expect(env.c.auth.setupCode).toBeNull();
    expect((await setUp('aaaa-bbbb-cccc')).headers.get('location')).toBe('/login');
    const res = await env.api('/api/v1/admin-password', {
      ...(await env.admin()),
      method: 'POST',
      json: { current: 'x', password: PASSWORD },
    });
    expect(res.status).toBe(409);
  });

  it('can be changed by who knows it, which logs the others out', async () => {
    env = await startEnv({ adminPasswordHash: '' });
    const cookie = cookieOf(await setUp(env.c.auth.setupCode!));
    const other = cookieOf(await post('/login', { password: PASSWORD }));
    const change = (current: string, password: string) =>
      env.api('/api/v1/admin-password', {
        token: null,
        method: 'POST',
        json: { current, password },
        headers: { cookie, origin: env.url },
      });
    expect((await change(PASSWORD, 'short')).status).toBe(400);
    const changed = await change(PASSWORD, 'a newer password');
    expect(changed.status).toBe(204);
    const status = async (c: string) =>
      (await env.api('/api/v1/info', { token: null, headers: { cookie: c } })).status;
    expect(await status(cookieOf(changed))).toBe(200);
    expect(await status(cookie)).toBe(401);
    expect(await status(other)).toBe(401);
    expect((await post('/login', { password: 'a newer password' })).headers.get('location')).toBe(
      '/',
    );
  });
});

describe('the tablet tool (Decision 41)', () => {
  const newCode = async (json: unknown) => {
    const res = await env.api('/api/v1/tool-codes', {
      ...(await env.admin()),
      method: 'POST',
      json,
    });
    return { status: res.status, ...((await res.json()) as { token: string; command: string }) };
  };
  const call = (token: string, method: string, path = '', json?: unknown) =>
    env.api(`/api/v1/tool${path}`, { token, method, ...(json ? { json } : {}) });

  it('sends the key and signed software, and its code opens nothing else', async () => {
    env = await startEnv({ artifactPublicKey: '' });
    const { token, command } = await newCode({ job: 'software', platforms: ['android', 'linux'] });
    expect(command).toBe(
      `docker run --rm -it -v "\${PWD}:/work" panelkeeper:tablets ${env.url} ${token}`,
    );
    expect(await (await call(token, 'GET')).json()).toMatchObject({
      job: 'software',
      platforms: ['android', 'linux'],
      updateKey: null,
      androidCertificate: null,
    });
    const upload = () =>
      env.api('/api/v1/tool/updates', {
        token,
        method: 'POST',
        body: new Uint8Array(signedUpdate('0.5.0-abc')),
        headers: { 'content-type': 'application/octet-stream' },
      });
    expect((await upload()).status).toBe(409); // no key yet
    expect((await call(token, 'PUT', '/key', { publicKey: 'ed25519:x' })).status).toBe(400);
    expect((await call(token, 'PUT', '/key', { publicKey: artifactPublicKey })).status).toBe(200);
    expect((await upload()).status).toBe(201);
    expect((await call(token, 'POST', '/setup-code')).status).toBe(403);
    for (const path of ['/devices', '/info', '/enrollment-tokens'])
      expect((await env.api(`/api/v1${path}`, { token })).status, path).toBe(401);
    expect((await call(token, 'DELETE')).status).toBe(204);
    expect((await call(token, 'GET')).status).toBe(401);
  });

  it('can’t replace a key that is trusted already', async () => {
    env = await startEnv({ artifactPublicKey });
    const { token } = await newCode({ job: 'software', platforms: ['linux'] });
    const other = `ed25519:${Buffer.alloc(32, 7).toString('base64')}`;
    expect((await call(token, 'PUT', '/key', { publicKey: other })).status).toBe(409);
    expect((await call(token, 'PUT', '/key', { publicKey: artifactPublicKey })).status).toBe(200);
    expect(env.c.artifacts.updateKey).toBe(artifactPublicKey);
  });

  it('gets one setup code for a stick', async () => {
    env = await startEnv({ artifactPublicKey });
    const { token } = await newCode({ job: 'stick', label: 'Hall', maxUses: 2 });
    const res = await call(token, 'POST', '/setup-code');
    expect(await res.json()).toMatchObject({
      linux: { PK_DEVICE_NAME: 'Hall', PK_CONTROLLER_URL: env.url },
    });
    expect((await call(token, 'POST', '/setup-code')).status).toBe(401);
    expect(env.c.store.listEnrollmentTokens()).toMatchObject([
      { label: 'Hall', platform: 'linux', maxUses: 2 },
    ]);
  });

  it('is started only by the admin, for a job that makes sense', async () => {
    env = await startEnv();
    const byToken = await env.api('/api/v1/tool-codes', { method: 'POST', json: { job: 'stick' } });
    expect(byToken.status).toBe(403);
    expect((await newCode({ job: 'stick', label: ' ' })).status).toBe(400);
    expect((await newCode({ job: 'software', platforms: ['ios'] })).status).toBe(400);
  });

  it('comes before the first setup code: without a key a tablet couldn’t join', async () => {
    env = await startEnv({ artifactPublicKey: '' });
    await expect(env.enrollToken('linux')).rejects.toThrow(/no_signing_key/);
  });
});

describe('the address check (Decision 42)', () => {
  it('finds itself at its public address', async () => {
    env = await startEnv();
    const res = await env.api('/api/v1/address-check', {
      ...(await env.admin()),
    });
    expect(await res.json()).toEqual({ result: 'ok', detail: null, untrustedProxy: false });
  });

  it('tells a proxy without WebSockets from an address nobody answers', async () => {
    env = await startEnv();
    // Without the Upgrade header the controller sees a plain request, and has no such page.
    const proxy = createServer((_req, res) => res.writeHead(404).end()).listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const { port } = proxy.address() as AddressInfo;
    expect(await checkAddress(`ws://127.0.0.1:${port}/agent/ws`)).toEqual({
      result: 'websocket',
      detail: 'HTTP 404',
    });
    proxy.close();
    expect(await checkAddress('ws://127.0.0.1:1/agent/ws')).toEqual({
      result: 'unreachable',
      detail: 'ECONNREFUSED',
    });
  });

  it('refuses a certificate tablets don’t trust', async () => {
    env = await startEnv();
    const dir = tempDir();
    const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
        .concat(['-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'])
        .concat(['-addext', 'subjectAltName=DNS:localhost']),
      { stdio: 'ignore' },
    );
    const server = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    expect(await checkAddress(`wss://localhost:${port}/agent/ws`)).toMatchObject({
      result: 'certificate',
    });
    server.close();
  });
});
