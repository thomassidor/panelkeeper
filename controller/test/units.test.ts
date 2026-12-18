import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type DeviceConfig } from '@panelkeeper/protocol';
import { hashSecret, tokenHash, verifySecret } from '../src/crypto.ts';
import { isOlderVersion } from '../src/deployments.ts';
import { DeviceService, patchConfig, withDefaults } from '../src/devices.ts';
import { EventBus } from '../src/events.ts';
import { mergePatch } from '../src/merge-patch.ts';
import { settingsFromEnv } from '../src/settings.ts';
import { Store } from '../src/store.ts';

const KEY = `ed25519:${generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64')}`;

describe('config merge', () => {
  it('follows RFC 7396: objects merge, arrays and scalars replace, null deletes', () => {
    expect(mergePatch({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { c: null, d: 3 }, l: [9] })).toEqual({
      a: { b: 1, d: 3 },
      l: [9],
    });
  });

  it('fills defaults and resets a nulled field to its default', () => {
    const base = withDefaults<DeviceConfig>({ name: 'x' }, DEFAULT_CONFIG);
    const changed = patchConfig(base, { display: { brightness: 40 } });
    expect(changed.display.brightness).toBe(40);
    expect(changed.kiosk).toEqual(base.kiosk);
    expect(patchConfig(changed, { display: { brightness: null } }).display.brightness).toBe(
      DEFAULT_CONFIG.display.brightness,
    );
  });

  it('rejects invalid values and non-object patches', () => {
    const base = withDefaults<DeviceConfig>({ name: 'x' }, DEFAULT_CONFIG);
    expect(() => patchConfig(base, { display: { brightness: -1 } })).toThrow(/brightness/);
    expect(() => patchConfig(base, [1])).toThrow(/JSON object/);
  });

  it('sets rotation per platform, and gives configs stored before android.rotation "auto"', () => {
    const oldAndroid: Partial<DeviceConfig['android']> = { ...DEFAULT_CONFIG.android };
    delete oldAndroid.rotation;
    const stored = withDefaults<DeviceConfig>({ name: 'x', android: oldAndroid }, DEFAULT_CONFIG);
    expect(stored.android.rotation).toBe('auto');
    expect(patchConfig(stored, { linux: { rotation: '90' } }).linux.rotation).toBe('90');
    expect(patchConfig(stored, { android: { rotation: '270' } }).android.rotation).toBe('270');
    expect(() => patchConfig(stored, { linux: { rotation: 'auto' } })).toThrow(/rotation/);
    expect(() => patchConfig(stored, { android: { rotation: '45' } })).toThrow(/rotation/);
  });

  it('turns cameras one at a time, and can take a turn back', () => {
    const stored = withDefaults<DeviceConfig>({ name: 'x' }, DEFAULT_CONFIG);
    expect(stored.cameras).toEqual({});
    const front = patchConfig(stored, { cameras: { front: { rotation: '180' } } });
    const both = patchConfig(front, { cameras: { back: { rotation: '90' } } });
    expect(both.cameras).toEqual({ front: { rotation: '180' }, back: { rotation: '90' } });
    expect(patchConfig(both, { cameras: { front: null } }).cameras).toEqual({
      back: { rotation: '90' },
    });
    expect(() => patchConfig(stored, { cameras: { front: { rotation: 'auto' } } })).toThrow();
  });
});

describe('secrets', () => {
  it('hashes with argon2id and verifies', async () => {
    const phc = await hashSecret('s3cret');
    expect(phc).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifySecret('s3cret', phc)).toBe(true);
    expect(await verifySecret('nope', phc)).toBe(false);
    expect(await verifySecret('s3cret', 'garbage')).toBe(false);
  });
});

describe('enrollment token lifecycle', () => {
  const settings = settingsFromEnv({
    PK_PUBLIC_URL: 'https://pk.test',
    PK_ARTIFACT_PUBLIC_KEY: KEY,
  });
  const req = (enrollmentToken: string) => ({
    enrollmentToken,
    platform: 'linux' as const,
    hardware: { manufacturer: null, model: null, serial: null },
    agentVersion: '0',
  });

  it('honours maxUses and expiry, and stores only the hash', async () => {
    const store = new Store(':memory:');
    const svc = new DeviceService(store, settings);
    const { token } = svc.createEnrollmentToken({ label: 'Hall', platform: 'linux', maxUses: 2 });
    expect(store.getEnrollmentToken(tokenHash(token))?.maxUses).toBe(2);
    expect(JSON.stringify(store.db.prepare('SELECT * FROM enrollment_tokens').all())).not.toContain(
      token,
    );

    const first = await svc.enroll(req(token));
    expect(store.getDevice(first.deviceId)?.name).toBe('Hall');
    expect(store.getConfig(first.deviceId)?.config.kiosk.url).toBe('https://pk.test/welcome');
    await svc.enroll(req(token));
    await expect(svc.enroll(req(token))).rejects.toMatchObject({ status: 410 });

    const { token: old } = svc.createEnrollmentToken({ label: 'Old', platform: 'linux' });
    store.db
      .prepare('UPDATE enrollment_tokens SET expires_at = ? WHERE token_hash = ?')
      .run(new Date(Date.now() - 1000).toISOString(), tokenHash(old));
    await expect(svc.enroll(req(old))).rejects.toMatchObject({ status: 410 });
    store.close();
  });

  it('validates ttl and maxUses', () => {
    const svc = new DeviceService(new Store(':memory:'), settings);
    expect(() =>
      svc.createEnrollmentToken({ label: 'x', platform: 'linux', maxUses: 0 }),
    ).toThrow();
    expect(() =>
      svc.createEnrollmentToken({ label: 'x', platform: 'linux', ttlHours: 0 }),
    ).toThrow();
  });
});

describe('event bus replay', () => {
  it('replays after a known id and asks for a resync otherwise', () => {
    const bus = new EventBus(3);
    const ids = [1, 2, 3, 4].map(
      (n) => bus.publish({ type: 'device.offline', deviceId: `d${n}`, data: {} }).id,
    );
    expect(bus.since(ids[2]!)?.map((e) => e.event.deviceId)).toEqual(['d4']);
    expect(bus.since(ids[3]!)).toEqual([]);
    // d1 left the 3-event buffer, but resuming after it misses nothing (d2–d4 are kept)…
    expect(bus.since(ids[0]!)?.length).toBe(3);
    // …until d2 leaves too: then there is a gap and the client must resync.
    bus.publish({ type: 'device.offline', deviceId: 'd5', data: {} });
    expect(bus.since(ids[0]!)).toBeNull();
    expect(bus.since('ffffffff-1')).toBeNull();
  });
});

describe('settings', () => {
  it('requires a public URL and refuses plain http unless allowed', () => {
    expect(() => settingsFromEnv({})).toThrow(/PK_PUBLIC_URL/);
    expect(() =>
      settingsFromEnv({
        PK_PUBLIC_URL: 'https://pk.test',
        PK_ARTIFACT_PUBLIC_KEY: KEY,
        PK_TIMEZONE: 'Europe/Berln',
      }),
    ).toThrow(/PK_TIMEZONE/);
    const withLocation = (PK_LOCATION?: string) =>
      settingsFromEnv({
        PK_PUBLIC_URL: 'https://pk.test',
        PK_ARTIFACT_PUBLIC_KEY: KEY,
        PK_LOCATION,
      }).defaultLocation;
    expect(withLocation()).toBeNull();
    expect(withLocation('-33.9, 151.2')).toEqual({ latitude: -33.9, longitude: 151.2 });
    for (const bad of ['Berlin', '52.5', '91, 0', '0, 181'])
      expect(() => withLocation(bad), bad).toThrow(/PK_LOCATION/);
    expect(() => settingsFromEnv({ PK_PUBLIC_URL: 'http://nas:8470' })).toThrow(
      /PK_ALLOW_INSECURE_HTTP/,
    );
    expect(
      settingsFromEnv({
        PK_PUBLIC_URL: 'http://nas:8470',
        PK_ALLOW_INSECURE_HTTP: 'true',
        PK_ARTIFACT_PUBLIC_KEY: KEY,
      }).port,
    ).toBe(8470);
  });

  it('requires the key updates are signed with: there is no default', () => {
    const url = { PK_PUBLIC_URL: 'https://pk.test' };
    expect(() => settingsFromEnv(url)).toThrow(/PK_ARTIFACT_PUBLIC_KEY.*pnpm signing-key/);
    expect(() => settingsFromEnv({ ...url, PK_ARTIFACT_PUBLIC_KEY: 'ed25519:nonsense' })).toThrow(
      /PK_ARTIFACT_PUBLIC_KEY/,
    );
    const zeros = `ed25519:${Buffer.alloc(32).toString('base64')}`;
    expect(() => settingsFromEnv({ ...url, PK_ARTIFACT_PUBLIC_KEY: zeros })).toThrow(
      /PK_ARTIFACT_PUBLIC_KEY/,
    );
    expect(settingsFromEnv({ ...url, PK_ARTIFACT_PUBLIC_KEY: KEY }).artifactPublicKey).toBe(KEY);
  });

  it('trusts X-Forwarded-For from as many proxies as it is told, and only those', () => {
    const trust = (PK_TRUST_PROXY?: string) =>
      settingsFromEnv({
        PK_PUBLIC_URL: 'https://pk.test',
        PK_ARTIFACT_PUBLIC_KEY: KEY,
        ...(PK_TRUST_PROXY === undefined ? {} : { PK_TRUST_PROXY }),
      }).trustProxy;
    expect(trust()).toBe(false);
    expect(trust('false')).toBe(false);
    expect(trust('true')).toBe(1); // one proxy: the address it saw, not one a client wrote
    expect(trust('2')).toBe(2);
    expect(trust('172.18.0.0/16, 127.0.0.1')).toBe('172.18.0.0/16, 127.0.0.1');
    expect(() => trust('yes please')).toThrow(/PK_TRUST_PROXY/);
  });

  it('lets anyone watch live video unless told which addresses may', () => {
    const allow = (PK_RTSP_ALLOW?: string) =>
      settingsFromEnv({
        PK_PUBLIC_URL: 'https://pk.test',
        PK_ARTIFACT_PUBLIC_KEY: KEY,
        ...(PK_RTSP_ALLOW === undefined ? {} : { PK_RTSP_ALLOW }),
      }).rtspAllow;
    expect(allow()).toEqual([]);
    expect(allow(' ')).toEqual([]);
    expect(allow('192.168.1.20, 10.0.0.0/8,fd00::/8')).toEqual([
      '192.168.1.20',
      '10.0.0.0/8',
      'fd00::/8',
    ]);
    for (const bad of [
      'homey.example.com',
      '10.0.0.0/33',
      '192.168.1.300',
      '10.0.0.0/',
      'fd00::/129',
    ])
      expect(() => allow(bad), bad).toThrow(/PK_RTSP_ALLOW/);
  });
});

describe('audit log', () => {
  it('keeps only the newest entries, and none older than its age limit', () => {
    const store = new Store(':memory:');
    for (let i = 0; i < 10; i++) store.audit({ actor: 'admin', action: `a${i}` });
    store.db
      .prepare("UPDATE audit_log SET ts = '2000-01-01T00:00:00.000Z' WHERE action = 'a9'")
      .run();
    store.pruneAudit(5, 365);
    expect(store.listAudit().map((e) => e.action)).toEqual(['a8', 'a7', 'a6', 'a5']);
    store.close();
  });
});

describe('database backups', () => {
  it('writes a complete snapshot and keeps the newest 7', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pk-'));
    try {
      const store = new Store(join(dir, 'data'));
      store.insertApiToken('tok_1', 'homey', 'h');
      for (let day = 1; day <= 9; day++) {
        store.backup(join(dir, 'b'), 7, new Date(Date.UTC(2026, 0, day)));
      }
      store.close();
      const files = readdirSync(join(dir, 'b')).sort();
      expect(files).toHaveLength(7);
      expect(files[0]).toBe('panelkeeper-2026-01-03.db');

      const snapshot = new DatabaseSync(join(dir, 'b', 'panelkeeper-2026-01-09.db'));
      expect(snapshot.prepare('SELECT name FROM api_tokens').all()).toEqual([{ name: 'homey' }]);
      snapshot.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('isOlderVersion', () => {
  it('compares major.minor.patch numerically and ignores builds and odd versions', () => {
    expect(isOlderVersion('0.1.9', '0.2.0-8578d8d')).toBe(true);
    expect(isOlderVersion('0.9.0', '0.10.0')).toBe(true);
    expect(isOlderVersion('0.10.0', '0.9.0')).toBe(false);
    expect(isOlderVersion('0.2.0-abc', '0.2.0-def')).toBe(false);
    expect(isOlderVersion('dev', '0.2.0')).toBe(false);
  });
});
