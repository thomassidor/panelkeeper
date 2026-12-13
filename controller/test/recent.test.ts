// docs/03-controller.md Decision 32: a panel's recent events and when someone was last seen.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events.ts';
import { RecentEvents } from '../src/recent.ts';
import { startEnv, type TestEnv } from './helpers.ts';

const event = (deviceId: string, name: string, data: unknown = {}) =>
  ({ type: 'device.event', deviceId, data: { event: name, data } }) as const;

describe('RecentEvents', () => {
  it('keeps what happened to each panel, newest first, in the shape SSE sends', () => {
    const bus = new EventBus();
    const recent = new RecentEvents(bus);
    bus.publish({ type: 'device.online', deviceId: 'a', data: { agentVersion: '1.0.0' } });
    bus.publish(event('a', 'kiosk.loaded', { url: 'http://x', title: 'X' }));
    bus.publish(event('b', 'kiosk.error', { message: 'nope' }));

    const a = recent.list('a');
    expect(a.map((e) => e.type)).toEqual(['device.event', 'device.online']);
    expect(a[0]).toMatchObject({
      deviceId: 'a',
      event: 'kiosk.loaded',
      data: { url: 'http://x', title: 'X' },
    });
    expect(a[0]!.ts).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(a[1]).toMatchObject({ agentVersion: '1.0.0' });
    expect(recent.list('b')).toHaveLength(1);
    expect(recent.list('c')).toEqual([]);
  });

  it('leaves out status reports, touches, people leaving and chatty logs', () => {
    const bus = new EventBus();
    const recent = new RecentEvents(bus);
    bus.publish({ type: 'device.state', deviceId: 'a', data: { patch: { battery: {} } } });
    bus.publish(event('a', 'touch'));
    bus.publish(event('a', 'person', { present: false }));
    bus.publish(event('a', 'agent.log', { level: 'debug', message: 'x' }));
    bus.publish(event('a', 'agent.log', { level: 'info', message: 'x' }));
    bus.publish(event('a', 'agent.log', { level: 'warn', message: 'disk' }));
    bus.publish(event('a', 'person', { present: true }));
    expect(recent.list('a').map((e) => e.event)).toEqual(['person', 'agent.log']);
  });

  it('keeps only the newest ones', () => {
    const bus = new EventBus();
    const recent = new RecentEvents(bus, 3);
    for (let i = 0; i < 5; i++) bus.publish(event('a', 'kiosk.loaded', { url: `u${i}` }));
    expect(recent.list('a').map((e) => (e.data as { url: string }).url)).toEqual([
      'u4',
      'u3',
      'u2',
    ]);
  });

  it('remembers when someone last came in front of the camera', () => {
    const bus = new EventBus();
    const recent = new RecentEvents(bus, 2);
    expect(recent.lastPersonAt('a')).toBeNull();
    const seen = bus.publish(event('a', 'person', { present: true }));
    bus.publish(event('a', 'person', { present: false }));
    // Pushed out of the list, but still remembered.
    bus.publish(event('a', 'kiosk.loaded'));
    bus.publish(event('a', 'kiosk.loaded'));
    expect(recent.list('a').some((e) => e.event === 'person')).toBe(false);
    expect(recent.lastPersonAt('a')).toBe(seen.ts);
  });

  it('forgets a panel', () => {
    const bus = new EventBus();
    const recent = new RecentEvents(bus);
    bus.publish(event('a', 'person', { present: true }));
    recent.forget('a');
    expect(recent.list('a')).toEqual([]);
    expect(recent.lastPersonAt('a')).toBeNull();
  });
});

describe('GET /devices/:id', () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await startEnv();
  });
  afterAll(async () => {
    await env.close();
  });

  it('includes the recent events and when someone was last seen', async () => {
    const agent = env.agent(1, { enrollmentToken: await env.enrollToken() });
    const config = new Promise((r) => agent.once('config', r));
    await agent.start();
    await config;
    const id = agent.deviceId!;
    const seen = env.c.bus.publish(event(id, 'person', { present: true }));

    const d = (await (await env.api(`/api/v1/devices/${id}`)).json()) as {
      recentEvents: { type: string; event?: string }[];
      lastPersonAt: string | null;
    };
    expect(d.lastPersonAt).toBe(seen.ts);
    expect(d.recentEvents).toContainEqual(
      expect.objectContaining({ type: 'device.event', event: 'person' }),
    );
    expect(d.recentEvents.some((e) => e.type === 'device.online')).toBe(true);

    // The list of all panels stays light.
    const { devices } = (await (await env.api('/api/v1/devices')).json()) as {
      devices: Record<string, unknown>[];
    };
    expect(devices[0]).not.toHaveProperty('recentEvents');
  });
});
