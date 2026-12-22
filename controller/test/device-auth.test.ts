import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from '../src/crypto.ts';
import type { EventBus } from '../src/events.ts';
import { AgentHub, type Logger } from '../src/hub.ts';
import type { Settings } from '../src/settings.ts';
import type { DeviceRow, Store } from '../src/store.ts';
import { argon2Hash } from './helpers.ts';

vi.mock('../src/crypto.ts', { spy: true });

const SECRET = 'a-long-random-device-secret';
let device: DeviceRow;
let hub: AgentHub;
const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

const hubFor = (secretHash: string) => {
  device = { id: 'dev1', secretHash, revokedAt: null } as DeviceRow;
  const store = {
    getDevice: (id: string) => (id === device.id ? device : null),
    setDeviceSecretHash: (_id: string, hash: string) => (device.secretHash = hash),
  } as unknown as Store;
  hub = new AgentHub(store, {} as EventBus, {} as Settings, log);
};
beforeEach(() => vi.mocked(crypto.verifyArgon2).mockClear());

const bearer = (secret: string) => `Bearer ${device.id}:${secret}`;

describe('device authentication', () => {
  it('checks a secret by its SHA-256, without argon2', async () => {
    hubFor(crypto.secretDigest(SECRET));
    expect(await hub.authenticate(bearer(SECRET))).toBe(device);
    expect(await hub.authenticate(bearer('wrong'))).toBeNull();
    expect(crypto.verifyArgon2).not.toHaveBeenCalled();
  });

  it('refuses a revoked device', async () => {
    hubFor(crypto.secretDigest(SECRET));
    device.revokedAt = '2026-12-13T00:00:00Z';
    expect(await hub.authenticate(bearer(SECRET))).toBeNull();
  });

  it('checks an argon2 secret once more, then keeps its SHA-256', async () => {
    hubFor(await argon2Hash(SECRET));
    expect(await hub.authenticate(bearer('wrong'))).toBeNull();
    expect(crypto.isArgon2(device.secretHash)).toBe(true);
    expect(await hub.authenticate(bearer(SECRET))).toMatchObject({ id: 'dev1' });
    expect(device.secretHash).toBe(crypto.secretDigest(SECRET));
    expect(await hub.authenticate(bearer(SECRET))).toBe(device);
    expect(crypto.verifyArgon2).toHaveBeenCalledTimes(2);
  });

  it('runs only a bounded number of argon2 checks for a flood of wrong secrets', async () => {
    hubFor(await argon2Hash(SECRET));
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) => hub.authenticate(bearer(`junk-${i}`))),
    );
    const busy = results.filter((r) => r.status === 'rejected');
    expect(busy.length).toBeGreaterThan(0);
    for (const r of busy) expect(r.reason).toMatchObject({ status: 503, code: 'busy' });
    expect(results.every((r) => r.status === 'rejected' || r.value === null)).toBe(true);
    expect(vi.mocked(crypto.verifyArgon2).mock.calls.length).toBeLessThanOrEqual(18);
  });
});
