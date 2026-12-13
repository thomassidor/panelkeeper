import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeUpdateHeader } from '@panelkeeper/protocol';
import type { FakeAgent } from '@panelkeeper/simulator';
import { choosePlatforms, pushUpdate } from '../scripts/push-update.ts';
import { startEnv, until, type TestEnv } from './helpers.ts';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const artifactPublicKey = `ed25519:${publicKey.export({ format: 'der', type: 'spki' }).toString('base64')}`;

function updateFile(version: string) {
  const data = Buffer.from(`agent ${version}`);
  const digest = createHash('sha256').update(data).digest();
  const header = encodeUpdateHeader({
    panelkeeper: 1,
    platform: 'linux',
    version,
    size: data.length,
    sha256: digest.toString('hex'),
    signature: sign(null, digest, privateKey).toString('base64'),
  });
  return Buffer.concat([header, data]);
}

let env: TestEnv;
let lines: string[];
beforeEach(async () => {
  env = await startEnv({ artifactPublicKey });
  lines = [];
});
afterEach(() => env.close());

const started = async (index = 1): Promise<FakeAgent> => {
  const a = env.agent(index, { enrollmentToken: await env.enrollToken() });
  const ready = new Promise((r) => a.once('config', r));
  await a.start();
  await ready;
  return a;
};
const push = (version: string, opts: { devices?: string[]; token?: string } = {}) =>
  pushUpdate({
    controller: env.url,
    token: env.apiToken,
    file: updateFile(version),
    log: (line) => lines.push(line),
    pollMs: 20,
    settleMs: 300,
    ...opts,
  });
const versions = () => env.c.store.listArtifacts().map((a) => a.version);

describe('pushUpdate', () => {
  it('uploads, and updates every tablet that is online', async () => {
    const a = await started(1);
    const b = await started(2);
    const off = await started(3);
    await off.stop();
    await until(() => !env.c.hub.isOnline(off.deviceId!));
    expect(await push('0.2.0-abc')).toBe(true);
    expect([a.agentVersion, b.agentVersion]).toEqual(['0.2.0-abc', '0.2.0-abc']);
    expect(env.c.store.listDeployments()).toHaveLength(2);
    expect(lines.join('\n')).toContain('sim-3: skipped (offline)');
  });

  it('updates only the named tablets', async () => {
    const a = await started(1);
    const b = await started(2);
    const before = a.agentVersion;
    expect(await push('0.2.0-abc', { devices: ['SIM-2'] })).toBe(true);
    expect([a.agentVersion, b.agentVersion]).toEqual([before, '0.2.0-abc']);
  });

  it('pushes the same version again without uploading it twice', async () => {
    await started();
    expect(await push('0.2.0-abc')).toBe(true);
    expect(await push('0.2.0-abc')).toBe(true);
    expect(versions()).toEqual(['0.2.0-abc']);
  });

  it('fails when a tablet refuses the update', async () => {
    (await started()).failNextUpdate('not enough space');
    expect(await push('0.2.0-abc')).toBe(false);
    expect(lines.join('\n')).toContain('sim-1: failed: not enough space');
  });

  it('fails when a tablet connects with the new version and then goes back', async () => {
    const a = await started();
    const pushed = push('0.2.0-abc');
    await until(() => env.c.store.listDeployments()[0]?.status === 'done', 3000);
    env.c.bus.publish({
      type: 'device.event',
      deviceId: a.deviceId!,
      data: {
        event: 'agent.updateFailed',
        data: { version: '0.2.0-abc', error: 'the kiosk keeps stopping' },
      },
    });
    expect(await pushed).toBe(false);
    expect(lines.join('\n')).toContain('the kiosk keeps stopping');
  });

  it('deletes earlier builds of uncommitted changes, and only those', async () => {
    await started();
    for (const v of ['0.2.0-abc', '0.2.0-abc-dirty-1', '0.2.0-abc-dirty-2']) await push(v);
    expect(versions().sort()).toEqual(['0.2.0-abc', '0.2.0-abc-dirty-2']);
  });

  it.each([
    ['a wrong token', { token: 'nope' }, /token/],
    ['an unknown tablet', { devices: ['Kitchen'] }, /no tablet named "Kitchen".*sim-1/],
  ])('explains %s', async (_what, opts, message) => {
    await started();
    await expect(push('0.2.0-abc', opts)).rejects.toThrow(message);
  });

  it('explains that no tablet is online', async () => {
    await expect(push('0.2.0-abc')).rejects.toThrow(/no Linux tablet is online/);
    expect(versions()).toEqual([]);
  });
});

describe('choosePlatforms', () => {
  const tablets = [
    { id: '1', name: 'Kitchen', platform: 'linux', online: true },
    { id: '2', name: 'Hallway', platform: 'android', online: true },
    { id: '3', name: 'Office', platform: 'linux', online: false },
    { id: '4', name: 'Bedroom', platform: 'android', online: false },
  ];

  it('picks every platform with a tablet online, Linux first', () => {
    expect(choosePlatforms(tablets)).toEqual([
      { platform: 'linux', names: [] },
      { platform: 'android', names: [] },
    ]);
    expect(choosePlatforms(tablets.filter((t) => t.id !== '2'))).toEqual([
      { platform: 'linux', names: [] },
    ]);
  });

  it('keeps to the platforms asked for', () => {
    expect(choosePlatforms(tablets, { only: ['android'] })).toEqual([
      { platform: 'android', names: [] },
    ]);
  });

  it('picks the platforms of the named tablets, offline ones too', () => {
    expect(choosePlatforms(tablets, { names: ['bedroom', 'Kitchen'] })).toEqual([
      { platform: 'linux', names: ['Kitchen'] },
      { platform: 'android', names: ['Bedroom'] },
    ]);
  });

  it.each([
    ['an unknown tablet', { names: ['Garage'] }, /no tablet named "Garage".*Kitchen/],
    [
      'a named tablet of another platform',
      { names: ['Hallway'], only: ['linux' as const] },
      /Hallway is an Android tablet/,
    ],
  ])('explains %s', (_what, opts, message) => {
    expect(() => choosePlatforms(tablets, opts)).toThrow(message);
  });

  it('explains that no tablet is online', () => {
    const offline = tablets.filter((t) => !t.online);
    expect(() => choosePlatforms(offline)).toThrow(/no tablet is online/);
    expect(() => choosePlatforms(offline, { only: ['linux'] })).toThrow(
      /no Linux tablet is online/,
    );
  });
});
