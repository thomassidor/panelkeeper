// OTA updates: upload, deployments to online and offline devices, and how they end.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeUpdateHeader, type CmdMessage, type UpdateHeader } from '@panelkeeper/protocol';
import type { FakeAgent } from '@panelkeeper/simulator';
import { ADMIN_PASSWORD, startEnv, until, type TestEnv } from './helpers.ts';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const artifactPublicKey = `ed25519:${publicKey.export({ format: 'der', type: 'spki' }).toString('base64')}`;

const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;
interface DeploymentJson {
  id: string;
  deviceId: string;
  version: string;
  status: string;
  error: string | null;
}

/** A signed update file; `over` replaces header fields afterwards. */
function updateFile(
  version: string,
  over: Partial<UpdateHeader> = {},
  content = `agent ${version}`,
) {
  const data = Buffer.from(content);
  const digest = createHash('sha256').update(data).digest();
  const header = encodeUpdateHeader({
    panelkeeper: 1,
    platform: 'linux',
    version,
    size: data.length,
    sha256: digest.toString('hex'),
    signature: sign(null, digest, privateKey).toString('base64'),
    ...over,
  });
  return Buffer.concat([header, data]);
}

let env: TestEnv;
let dataDir: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'pk-updates-'));
  env = await startEnv({ artifactPublicKey, dataDir });
});
afterEach(async () => {
  await env.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const upload = (body: Buffer) =>
  env.api('/api/v1/artifacts', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: new Uint8Array(body),
  });
const uploaded = async (version: string) => {
  const res = await upload(updateFile(version));
  expect(res.status).toBe(201);
  return (await json<{ id: string }>(res)).id;
};
const deploy = (artifactId: string, deviceIds: string[] | string) =>
  env.api('/api/v1/deployments', { method: 'POST', json: { artifactId, deviceIds } });
const deployments = async () =>
  (await json<{ deployments: DeploymentJson[] }>(await env.api('/api/v1/deployments'))).deployments;
const status = async (id: string) => (await deployments()).find((d) => d.id === id)!;
const started = async (index = 1, platform: 'linux' | 'android' = 'linux'): Promise<FakeAgent> => {
  const a = env.agent(index, { enrollmentToken: await env.enrollToken(platform), platform });
  const ready = new Promise((r) => a.once('config', r));
  await a.start();
  await ready;
  return a;
};
const deployedTo = async (artifactId: string, deviceIds: string[] | string) => {
  const res = await deploy(artifactId, deviceIds);
  expect(res.status).toBe(201);
  return (await json<{ deployments: DeploymentJson[] }>(res)).deployments;
};

describe('uploads', () => {
  it('accepts a signed update and keeps only the artifact', async () => {
    const id = await uploaded('0.2.0');
    const { artifacts } = await json<{ artifacts: Record<string, unknown>[] }>(
      await env.api('/api/v1/artifacts'),
    );
    expect(artifacts).toEqual([
      expect.objectContaining({ id, platform: 'linux', version: '0.2.0', size: 11 }),
    ]);
    expect(readdirSync(join(dataDir, 'artifacts'))).toHaveLength(1);
    const actions = env.c.store.listAudit().map((e) => e.action);
    expect(actions).toContain('artifact.upload');
  });

  it.each<[string, () => Buffer, number, string]>([
    ['something else entirely', () => Buffer.from('PK\x03\x04 a zip file'), 400, 'invalid_update'],
    ['an endless first line', () => Buffer.alloc(100_000, 'x'), 400, 'invalid_update'],
    ['nothing', () => Buffer.alloc(0), 400, 'invalid_update'],
    [
      'a damaged file',
      () => updateFile('0.2.0', { sha256: 'a'.repeat(64) }),
      400,
      'invalid_update',
    ],
    ['half a file', () => updateFile('0.2.0').subarray(0, -3), 400, 'invalid_update'],
    [
      'another signature',
      () => updateFile('0.2.0', { signature: Buffer.alloc(64).toString('base64') }),
      400,
      'bad_signature',
    ],
  ])('refuses %s', async (_what, file, code, error) => {
    const res = await upload(file());
    expect(res.status).toBe(code);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe(error);
    expect(readdirSync(join(dataDir, 'artifacts'))).toEqual([]);
  });

  it('refuses the same version twice', async () => {
    await uploaded('0.2.0');
    const res = await upload(updateFile('0.2.0'));
    expect(res.status).toBe(409);
    expect(readdirSync(join(dataDir, 'artifacts'))).toHaveLength(1);
  });

  it('needs credentials, and a same-origin request from a browser', async () => {
    expect((await env.api('/api/v1/artifacts', { method: 'POST', token: null })).status).toBe(401);
    const login = await fetch(`${env.url}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: ADMIN_PASSWORD }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const post = (origin: string) =>
      fetch(`${env.url}/api/v1/artifacts`, {
        method: 'POST',
        headers: { cookie, origin, 'content-type': 'application/octet-stream' },
        body: new Uint8Array(updateFile('0.2.0')),
      });
    expect((await post('https://evil.example')).status).toBe(403);
    expect((await post(env.url)).status).toBe(201);
  });

  it('deletes an update, unless a tablet is waiting for it', async () => {
    const a = await started();
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!));
    const id = await uploaded('0.2.0');
    const [d] = await deployedTo(id, [a.deviceId!]);
    const del = () => env.api(`/api/v1/artifacts/${id}`, { method: 'DELETE' });
    expect((await del()).status).toBe(409);
    expect((await env.api(`/api/v1/deployments/${d!.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await status(d!.id)).status).toBe('cancelled');
    expect((await del()).status).toBe(204);
    expect(readdirSync(join(dataDir, 'artifacts'))).toEqual([]);
    expect(
      (await json<{ artifacts: unknown[] }>(await env.api('/api/v1/artifacts'))).artifacts,
    ).toEqual([]);
    await uploaded('0.2.0'); // the version is free again
  });

  it('lets go of an update when the panel waiting for it is removed', async () => {
    const id = await uploaded('0.2.0');
    const a = await started();
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!), 3000, 'offline');
    const [d] = await deployedTo(id, [a.deviceId!]);
    expect((await status(d!.id)).status).toBe('pending');
    expect((await env.api(`/api/v1/devices/${a.deviceId}`, { method: 'DELETE' })).status).toBe(204);
    expect((await status(d!.id)).status).toBe('cancelled');
    expect((await env.api(`/api/v1/artifacts/${id}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('keeps an update a tablet is waiting for behind many newer deployments', async () => {
    const a = await started();
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!));
    const id = await uploaded('0.2.0');
    await deployedTo(id, [a.deviceId!]);
    const other = await uploaded('0.3.0');
    env.c.store.transaction(() => {
      for (let i = 0; i < 250; i++) env.c.store.insertDeployment(other, a.deviceId!);
    });
    expect((await env.api(`/api/v1/artifacts/${id}`, { method: 'DELETE' })).status).toBe(409);
  });
});

describe('downloads by devices', () => {
  it('need the device’s own credentials and its platform', async () => {
    const a = await started(1);
    const other = await started(2, 'android');
    const id = await uploaded('0.2.0');
    const get = (c?: { deviceId: string; deviceSecret: string }) =>
      fetch(`${env.url}/agent/artifacts/${id}/update.tar.gz`, {
        headers: c ? { authorization: `Bearer ${c.deviceId}:${c.deviceSecret}` } : {},
      });
    expect((await get()).status).toBe(401);
    expect((await get({ ...a.credentials!, deviceSecret: 'wrong' })).status).toBe(401);
    expect((await get(other.credentials)).status).toBe(404);
    const res = await get(a.credentials);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('11');
    expect(await res.text()).toBe('agent 0.2.0');
  });
});

describe('deployments', () => {
  it('updates an online device; its new version finishes the deployment', async () => {
    const a = await started();
    const id = await uploaded('0.2.0');
    const command = new Promise<CmdMessage>((r) =>
      a.on('command', (m: CmdMessage) => m.name === 'agent.update' && r(m)),
    );
    const [d] = await deployedTo(id, [a.deviceId!]);
    expect(d).toMatchObject({ deviceId: a.deviceId, version: '0.2.0' });
    expect((await command).params).toMatchObject({
      version: '0.2.0',
      url: `${env.url}/agent/artifacts/${id}/panelkeeper-linux-0.2.0.tar.gz`,
      sha256: createHash('sha256').update('agent 0.2.0').digest('hex'),
    });
    await until(async () => (await status(d!.id)).status === 'done', 3000, 'done');
    expect(a.agentVersion).toBe('0.2.0');
  });

  it('lets only the admin deploy a version older than a tablet runs', async () => {
    const a = await started(); // 0.2.0-sim
    const older = await uploaded('0.1.9');
    const res = await deploy(older, [a.deviceId!]);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'forbidden' } });
    const admin = await env.admin();
    const byAdmin = await env.api('/api/v1/deployments', {
      method: 'POST',
      json: { artifactId: older, deviceIds: [a.deviceId!] },
      ...admin,
    });
    expect(byAdmin.status).toBe(201);
  });

  it('queues for an offline device and delivers on reconnect', async () => {
    const a = await started();
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!));
    const [d] = await deployedTo(await uploaded('0.2.0'), 'all-linux');
    expect((await status(d!.id)).status).toBe('pending');
    const back = env.agent(1, { credentials: a.credentials });
    await back.start();
    await until(async () => (await status(d!.id)).status === 'done', 3000, 'done');
    expect(back.agentVersion).toBe('0.2.0');
  });

  it('a newer deployment replaces one that is still waiting', async () => {
    const a = await started();
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!));
    const [first] = await deployedTo(await uploaded('0.2.0'), [a.deviceId!]);
    const [second] = await deployedTo(await uploaded('0.3.0'), [a.deviceId!]);
    expect((await status(first!.id)).status).toBe('cancelled');
    const back = env.agent(1, { credentials: a.credentials });
    await back.start();
    await until(async () => (await status(second!.id)).status === 'done', 3000, 'done');
    expect(back.agentVersion).toBe('0.3.0');
  });

  it('fails when the device reports it could not update', async () => {
    const a = await started();
    a.failNextUpdate('not enough space');
    const [d] = await deployedTo(await uploaded('0.2.0'), [a.deviceId!]);
    await until(async () => (await status(d!.id)).status === 'failed', 3000, 'failed');
    expect((await status(d!.id)).error).toBe('not enough space');
  });

  it('fails when the device went back to its old version', async () => {
    const a = await started();
    a.rollBackNextUpdate('did not connect within 60 seconds');
    const [d] = await deployedTo(await uploaded('0.2.0'), [a.deviceId!]);
    await until(async () => (await status(d!.id)).status === 'failed', 3000, 'failed');
    expect((await status(d!.id)).error).toBe('did not connect within 60 seconds');
    // Trying again works.
    const [again] = await deployedTo(
      (await json<{ artifacts: { id: string }[] }>(await env.api('/api/v1/artifacts')))
        .artifacts[0]!.id,
      [a.deviceId!],
    );
    await until(async () => (await status(again!.id)).status === 'done', 3000, 'done');
    expect((await status(d!.id)).status).toBe('failed');
  });

  it('fails when the device never answers', async () => {
    const a = await started();
    env.c.settings.timing.updateTimeoutMs = 50;
    a.ignoreUpdates();
    const [d] = await deployedTo(await uploaded('0.2.0'), [a.deviceId!]);
    await until(async () => (await status(d!.id)).status === 'failed', 4000, 'failed');
  });

  it('fails for a device whose software has no updater', async () => {
    const conn = env.agent(9, {
      enrollmentToken: await env.enrollToken(),
      capabilities: (caps) => caps.filter((c) => c !== 'agent.update'),
    });
    const ready = new Promise((r) => conn.once('config', r));
    await conn.start();
    await ready;
    const [d] = await deployedTo(await uploaded('0.2.0'), [conn.deviceId!]);
    await until(async () => (await status(d!.id)).status === 'failed', 3000, 'failed');
    expect((await status(d!.id)).error).toMatch(/can’t update itself/);
  });

  it('is done at once on a device that already has the version', async () => {
    const a = await started();
    const id = await uploaded('0.2.0');
    const [d] = await deployedTo(id, [a.deviceId!]);
    await until(async () => (await status(d!.id)).status === 'done', 3000, 'done');
    const [again] = await deployedTo(id, [a.deviceId!]);
    expect(again!.status).toBe('done');
  });

  it('refuses unknown artifacts, unknown devices, other platforms and an update in progress', async () => {
    const a = await started(1);
    const tablet = await started(2, 'android');
    const id = await uploaded('0.2.0');
    expect((await deploy('nope', [a.deviceId!])).status).toBe(404);
    expect((await deploy(id, ['nope'])).status).toBe(404);
    expect((await deploy(id, [tablet.deviceId!])).status).toBe(400);
    expect((await deploy(id, [])).status).toBe(400);
    expect((await deploy(id, 'all-windows')).status).toBe(400);
    a.ignoreUpdates();
    await deployedTo(id, [a.deviceId!]);
    expect((await deploy(await uploaded('0.3.0'), [a.deviceId!])).status).toBe(409);
  });

  it('publishes every change as an event', async () => {
    const seen: string[] = [];
    env.c.bus.subscribe((e) => {
      if (e.event.type === 'deployment') seen.push(e.event.data.status);
    });
    const a = await started();
    const [d] = await deployedTo(await uploaded('0.2.0'), [a.deviceId!]);
    await until(async () => (await status(d!.id)).status === 'done', 3000, 'done');
    expect(seen).toEqual(['pending', 'sent', 'done']);
  });
});
