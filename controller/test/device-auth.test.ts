import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from '../src/crypto.ts';
import type { EventBus } from '../src/events.ts';
import { AgentHub, type Logger } from '../src/hub.ts';
import type { Settings } from '../src/settings.ts';
import type { DeviceRow, Store } from '../src/store.ts';

vi.mock('../src/crypto.ts', { spy: true });

const SECRET = 'a-long-random-device-secret';
let device: DeviceRow;
let hub: AgentHub;
const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

beforeAll(async () => {
  device = {
    id: 'dev1',
    secretHash: await crypto.hashSecret(SECRET),
    revokedAt: null,
  } as DeviceRow;
});
beforeEach(() => {
  vi.mocked(crypto.verifySecret).mockClear();
  const store = { getDevice: (id: string) => (id === device.id ? device : null) } as Store;
  hub = new AgentHub(store, {} as EventBus, {} as Settings, log);
});

const bearer = (secret: string) => `Bearer ${device.id}:${secret}`;

describe('device authentication', () => {
  it('checks a known secret with argon2 only once', async () => {
    expect(await hub.authenticate(bearer(SECRET))).toBe(device);
    expect(await hub.authenticate(bearer(SECRET))).toBe(device);
    expect(crypto.verifySecret).toHaveBeenCalledTimes(1);
  });

  it('still refuses a wrong secret, and a revoked device whose secret it knew', async () => {
    expect(await hub.authenticate(bearer(SECRET))).toBe(device);
    expect(await hub.authenticate(bearer('wrong'))).toBeNull();
    device.revokedAt = '2026-12-13T00:00:00Z';
    try {
      expect(await hub.authenticate(bearer(SECRET))).toBeNull();
    } finally {
      device.revokedAt = null;
    }
  });

  it('runs only a bounded number of argon2 checks for a flood of wrong secrets', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) => hub.authenticate(bearer(`junk-${i}`))),
    );
    const busy = results.filter((r) => r.status === 'rejected');
    expect(busy.length).toBeGreaterThan(0);
    for (const r of busy) expect(r.reason).toMatchObject({ status: 503, code: 'busy' });
    expect(results.every((r) => r.status === 'rejected' || r.value === null)).toBe(true);
    expect(vi.mocked(crypto.verifySecret).mock.calls.length).toBeLessThanOrEqual(40);
  });
});
