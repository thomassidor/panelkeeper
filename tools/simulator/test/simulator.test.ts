import jpeg from 'jpeg-js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CloseCode,
  FrameKind,
  mediaId,
  type AgentMessage,
  type HelloMessage,
  type ResultMessage,
  type StateMessage,
} from '@panelkeeper/protocol';
import type { AgentDriver } from '@panelkeeper/agent-core';
import { FakeAgent, type FakeAgentOptions } from '../src/fake-agent.ts';
import { StubController } from '../src/stub-controller.ts';

const fastTiming: FakeAgentOptions['timing'] = {
  statePatchDebounceMs: 10,
  streamKeepaliveTimeoutMs: 400,
  telemetryIntervalMs: 60_000,
  rebootDowntimeMs: 100,
  backoffInitialMs: 50,
};

let stub: StubController;
let url: string;
const agents: FakeAgent[] = [];

function makeAgent(index: number, extra: Partial<FakeAgentOptions> = {}): FakeAgent {
  const agent = new FakeAgent({
    controllerUrl: url,
    name: `sim-${index}`,
    index,
    platform: index % 2 === 1 ? 'linux' : 'android',
    enrollmentToken: 'pk_enr_test',
    timing: fastTiming,
    ...extra,
  });
  agents.push(agent);
  return agent;
}

const once = <T extends unknown[]>(agent: FakeAgent, event: string, timeoutMs = 3000) =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    agent.once(event, (...args: T) => {
      clearTimeout(t);
      resolve(args);
    });
  });

const ok = (r: ResultMessage) => {
  if (!r.ok) throw new Error(`command failed: ${r.error.code} ${r.error.message}`);
  return r.data;
};

beforeAll(async () => {
  stub = new StubController({ helloTimeoutMs: 500 });
  stub.addToken('pk_enr_test', 10);
  url = await stub.listen();
});

afterAll(async () => {
  await Promise.all(agents.map((a) => a.stop()));
  await stub.close();
});

afterEach(() => {
  expect(stub.invalid, 'every message the simulator sent must validate').toEqual([]);
});

describe('three simulated agents against the stub controller', () => {
  let a1: FakeAgent, a2: FakeAgent, a3: FakeAgent;

  it('enroll, connect, say hello and send a full state', async () => {
    const helloSeen = new Map<string, HelloMessage>();
    const firstAfterHello = new Map<string, AgentMessage>();
    stub.on('message', ({ deviceId, message }: { deviceId: string; message: AgentMessage }) => {
      if (message.type === 'hello') helloSeen.set(deviceId, message);
      else if (!firstAfterHello.has(deviceId)) firstAfterHello.set(deviceId, message);
    });

    [a1, a2, a3] = [makeAgent(1), makeAgent(2), makeAgent(3, { camera: false })];
    const applied = [a1, a2, a3].map((a) => once(a, 'config'));
    await Promise.all([a1, a2, a3].map((a) => a.start()));
    await Promise.all(applied);

    expect(stub.devices.size).toBe(3);
    for (const a of [a1, a2, a3]) {
      const hello = helloSeen.get(a.deviceId!)!;
      expect(hello.capabilities).toEqual(a.capabilities);
      expect(firstAfterHello.get(a.deviceId!)?.type).toBe('state');
      expect(a.state.kiosk.url).toBe('https://example.com/');
    }
    expect(helloSeen.get(a1.deviceId!)!.capabilities).toContain('system.exec');
    expect(helloSeen.get(a2.deviceId!)!.capabilities).toContain('kiosk.maintenance');
    expect(helloSeen.get(a3.deviceId!)!.capabilities).not.toContain('camera');
    expect(helloSeen.get(a3.deviceId!)!.cameras).toEqual([]);
  });

  it('say hello first, even while something happens and the hardware is slow', async () => {
    const agent = makeAgent(9);
    const { driver } = agent as unknown as { driver: AgentDriver };
    const identity = driver.identity.bind(driver);
    driver.identity = async () => {
      await new Promise((r) => setTimeout(r, 300));
      return identity();
    };
    const closed: unknown[] = [];
    agent.on('disconnected', (code) => closed.push(code));
    const types: string[] = [];
    const listen = ({ deviceId, message }: { deviceId: string; message: AgentMessage }) => {
      if (deviceId === agent.deviceId) types.push(message.type);
    };
    stub.on('message', listen);
    const busy = setInterval(() => agent.touch(), 10);
    const applied = once(agent, 'config');
    await agent.start();
    await applied;
    clearInterval(busy);
    stub.off('message', listen);
    expect(types.slice(0, 2)).toEqual(['hello', 'state']);
    expect(closed).toEqual([]);
    await agent.stop();
  });

  it('applies pushed config and reports it with config.applied and a state.patch', async () => {
    const applied = stub.waitFor((m) => m.type === 'config.applied' && m.configVersion === 2);
    const patch = stub.waitFor(
      (m, id) =>
        id === a1.deviceId &&
        m.type === 'state.patch' &&
        m.state.kiosk?.url === 'https://my.homey.app/x',
    );
    const version = stub.pushConfig(a1.deviceId!, {
      kiosk: { url: 'https://my.homey.app/x', reloadOnErrorS: 30, zoom: 1, userAgentSuffix: 'PK' },
    });
    expect(version).toBe(2);
    const { message } = await applied;
    expect(message).toMatchObject({ ok: true, errors: [] });
    await patch;
  });

  it('refuses a config with an unknown time zone and keeps working', async () => {
    const applied = stub.waitFor((m) => m.type === 'config.applied' && m.ok === false);
    stub.pushConfig(a1.deviceId!, { timezone: 'Europe/Berln' });
    const { message } = await applied;
    expect(message).toMatchObject({ errors: [expect.objectContaining({ path: '/timezone' })] });
    expect(ok(await stub.command(a1.deviceId!, 'kiosk.reload', {}))).toEqual({});
    stub.pushConfig(a1.deviceId!, { timezone: 'Europe/Berlin' });
  });

  it('reports a config it cannot read instead of ignoring it', async () => {
    const applied = stub.waitFor((m) => m.type === 'config.applied' && m.ok === false);
    const dev = stub.devices.get(a1.deviceId!)!;
    // A newer controller may send a value this agent's schema doesn't know.
    stub.sendRaw(a1.deviceId!, {
      type: 'config',
      configVersion: dev.configVersion + 1,
      config: { ...dev.config, telemetryIntervalS: 'often' },
    });
    const { message } = await applied;
    expect(message).toMatchObject({
      errors: [expect.objectContaining({ path: '/telemetryIntervalS' })],
    });
    expect(ok(await stub.command(a1.deviceId!, 'kiosk.reload', {}))).toEqual({});
  });

  it('round-trips display and kiosk commands', async () => {
    const id = a1.deviceId!;
    const patch = stub.waitFor(
      (m, d) => d === id && m.type === 'state.patch' && m.state.screen?.brightness === 40,
    );
    expect(ok(await stub.command(id, 'display.setBrightness', { value: 40 }))).toEqual({
      value: 40,
    });
    await patch;
    expect(ok(await stub.command(id, 'display.setPower', { on: false }))).toEqual({ on: false });
    expect(ok(await stub.command(id, 'kiosk.loadUrl', { url: 'https://example.org/' }))).toEqual({
      url: 'https://example.org/',
    });
    expect(ok(await stub.command(id, 'kiosk.reload', {}))).toEqual({});
    const logs = ok(await stub.command(id, 'logs.tail', { lines: 5 })) as { lines: string[] };
    expect(logs.lines.length).toBeGreaterThan(0);
    expect(logs.lines.length).toBeLessThanOrEqual(5);
  });

  it('answers errors with the right codes', async () => {
    const err = async (deviceId: string, name: string, params: Record<string, unknown>) => {
      const r = await stub.command(deviceId, name, params);
      return r.ok ? null : r.error.code;
    };
    expect(await err(a1.deviceId!, 'display.explode', {})).toBe('not_supported');
    expect(await err(a1.deviceId!, 'display.setBrightness', { value: 300 })).toBe('invalid_params');
    expect(await err(a1.deviceId!, 'kiosk.maintenance', { minutes: 5 })).toBe('not_supported'); // linux
    expect(await err(a1.deviceId!, 'system.exec', { cmd: ['id'], timeoutMs: 1000 })).toBe(
      'forbidden',
    );
    expect(await err(a3.deviceId!, 'camera.snapshot', {})).toBe('not_supported');
    expect(
      ok(await stub.command(a2.deviceId!, 'kiosk.maintenance', { minutes: 5 })),
    ).toHaveProperty('until');
  });

  it('sends the screenshot frame before the result, scaled to maxWidth', async () => {
    const id = a2.deviceId!;
    const before = stub.devices.get(id)!.frames.length;
    const r = await stub.command(id, 'screen.capture', { maxWidth: 320, quality: 50 });
    const { mediaId: mid } = ok(r) as { mediaId: string };
    const frames = stub.devices.get(id)!.frames;
    expect(frames.length).toBe(before + 1);
    const frame = frames.at(-1)!;
    expect(frame.kind).toBe(FrameKind.Screen);
    expect(frame.id).toBe(mid);
    expect([frame.payload[0], frame.payload[1]]).toEqual([0xff, 0xd8]);
    const img = jpeg.decode(frame.payload, { useTArray: true });
    expect(img.width).toBe(320);
    expect(img.height).toBe(200);
  });

  it('shows its screen picture instead of the test pattern, cameras keep the pattern', async () => {
    const red = Buffer.alloc(64 * 40 * 4);
    for (let i = 0; i < red.length; i += 4) red.set([220, 30, 30, 255], i);
    const pictured = makeAgent(5, {
      screenPicture: jpeg.encode({ data: red, width: 64, height: 40 }, 90).data,
    });
    const applied = once(pictured, 'config');
    await pictured.start();
    await applied;
    const id = pictured.deviceId!;
    const capture = async (name: string, params: Record<string, unknown>) => {
      ok(await stub.command(id, name, params));
      const img = jpeg.decode(stub.devices.get(id)!.frames.at(-1)!.payload, { useTArray: true });
      return { width: img.width, rgb: [...img.data.subarray(0, 3)] };
    };
    const screen = await capture('screen.capture', { maxWidth: 320, quality: 80 });
    expect(screen.width).toBe(320);
    const [r, g, b] = screen.rgb;
    expect(r).toBeGreaterThan(180); // not dimmed, like a real screenshot
    expect(r! - Math.max(g!, b!)).toBeGreaterThan(60);
    const camera = await capture('camera.snapshot', { maxWidth: 320, quality: 80 });
    expect(camera.rgb[0]! - Math.max(camera.rgb[1]!, camera.rgb[2]!)).toBeLessThan(60);
  });

  it('streams camera frames while kept alive and stops on its own without keepalives', async () => {
    const id = a1.deviceId!;
    const streamId = mediaId();
    ok(await stub.command(id, 'camera.stream.start', { streamId, fps: 15, maxWidth: 160 }));
    const keepalive = setInterval(() => stub.keepalive(id, streamId), 100);
    let count = 0;
    const onFrame = (e: { deviceId: string; frame: { id: string; kind: number } }) => {
      if (e.frame.id === streamId && e.frame.kind === FrameKind.Camera) count++;
    };
    stub.on('frame', onFrame);
    await new Promise((r) => setTimeout(r, 700)); // longer than the 400 ms keepalive timeout
    expect(count).toBeGreaterThanOrEqual(4);
    expect(a1.activeStreams).toContain(streamId);

    clearInterval(keepalive);
    const [stopped, why] = await once<[string, string]>(a1, 'streamStopped', 2000);
    expect(stopped).toBe(streamId);
    expect(why).toBe('keepalive timeout');
    stub.off('frame', onFrame);
  });

  it('stops a stream on request', async () => {
    const id = a2.deviceId!;
    const streamId = mediaId();
    ok(await stub.command(id, 'screen.stream.start', { streamId, fps: 5 }));
    await stub.waitForFrame((f, d) => d === id && f.id === streamId);
    ok(await stub.command(id, 'screen.stream.stop', { streamId }));
    expect(a2.activeStreams).not.toContain(streamId);
  });

  it('emits touch events, throttled', async () => {
    const touches = () =>
      stub.devices
        .get(a1.deviceId!)!
        .messages.filter((m) => m.type === 'event' && m.event === 'touch').length;
    const before = touches();
    const ev = stub.waitFor(
      (m, d) => d === a1.deviceId && m.type === 'event' && m.event === 'touch',
    );
    a1.touch();
    a1.touch();
    a1.touch();
    await ev;
    await new Promise((r) => setTimeout(r, 50));
    expect(touches() - before).toBe(1);
  });

  it('comes back after a reboot with a fresh full state', async () => {
    const id = a2.deviceId!;
    const offline = once(a2, 'disconnected');
    ok(await stub.command(id, 'device.reboot', {}));
    await offline;
    const { message } = await stub.waitFor(
      (m, d): m is StateMessage => d === id && m.type === 'state',
      3000,
    );
    expect(message.state.configVersion).toBe(1);
    expect(stub.devices.get(id)!.ws).not.toBeNull();
  });

  it('reconnects with the new version after agent.update', async () => {
    const id = a3.deviceId!;
    const hello = stub.waitFor((m, d): m is HelloMessage => d === id && m.type === 'hello', 3000);
    const r = await stub.command(id, 'agent.update', {
      version: '0.2.0',
      url: `${url}/agent/artifacts/x/agent.tgz`,
      sha256: 'a'.repeat(64),
      signature: 'c2ln',
    });
    expect(ok(r)).toEqual({ version: '0.2.0' });
    expect((await hello).message.agentVersion).toBe('0.2.0');
    expect(
      stub.devices
        .get(id)!
        .messages.some((m) => m.type === 'event' && m.event === 'agent.updating'),
    ).toBe(true);
  });

  it('a second connection for the same device replaces the first (4009, no reconnect)', async () => {
    const clone = makeAgent(1, { credentials: a1.credentials });
    const closed = once<[number]>(a1, 'disconnected');
    await clone.start();
    const [code] = await closed;
    expect(code).toBe(CloseCode.Replaced);
    await new Promise((r) => setTimeout(r, 300));
    expect(a1.connected).toBe(false);
    expect(clone.connected).toBe(true);
    await clone.stop();
  });

  it('stops after the device is revoked (4003)', async () => {
    const closed = once<[number]>(a3, 'disconnected');
    stub.revoke(a3.deviceId!);
    const [code] = await closed;
    expect(code).toBe(CloseCode.AuthFailed);
    await new Promise((r) => setTimeout(r, 300));
    expect(a3.connected).toBe(false);
  });
});

describe('enrollment errors', () => {
  it('rejects unknown and used-up tokens', async () => {
    stub.addToken('pk_enr_once', 1);
    await makeAgent(10, { enrollmentToken: 'pk_enr_once' }).enroll();
    await expect(makeAgent(11, { enrollmentToken: 'pk_enr_once' }).enroll()).rejects.toThrow(
      /410 token_expired_or_used/,
    );
    await expect(makeAgent(12, { enrollmentToken: 'pk_enr_nope' }).enroll()).rejects.toThrow(
      /401 invalid_token/,
    );
  });
});

describe('a busy controller', () => {
  it('is retried with a growing delay, not every second', async () => {
    const busy = new StubController({ helloTimeoutMs: 500 });
    busy.addToken('pk_enr_busy', 1);
    const busyUrl = await busy.listen();
    const agent = makeAgent(22, { controllerUrl: busyUrl, enrollmentToken: 'pk_enr_busy' });
    try {
      busy.busy = true;
      let closes = 0;
      agent.on('disconnected', () => closes++);
      await agent.start();
      await new Promise((r) => setTimeout(r, 1200));
      // 50 ms doubling: 50, 100, 200, 400 ms… With the delay reset on every open, ~20.
      expect(closes).toBeGreaterThan(1);
      expect(closes).toBeLessThan(8);
    } finally {
      await agent.stop();
      await busy.close();
    }
  });
});

describe('a controller that goes quiet', () => {
  it('is given up on and reconnected to after offlineAfterMs without a ping', async () => {
    const quiet = new StubController({ helloTimeoutMs: 500, pingIntervalMs: 0 });
    quiet.addToken('pk_enr_quiet', 1);
    const quietUrl = await quiet.listen();
    const agent = makeAgent(20, {
      controllerUrl: quietUrl,
      enrollmentToken: 'pk_enr_quiet',
      timing: { ...fastTiming, offlineAfterMs: 300 },
    });
    try {
      const first = once(agent, 'connected');
      await agent.start();
      await first;
      const [code] = await once<[number]>(agent, 'disconnected', 2000);
      expect(code).toBe(1006);
      await once(agent, 'connected', 2000);
    } finally {
      await agent.stop();
      await quiet.close();
    }
  });

  it('stays connected while the controller pings', async () => {
    const pinging = new StubController({ helloTimeoutMs: 500, pingIntervalMs: 100 });
    pinging.addToken('pk_enr_ping', 1);
    const pingUrl = await pinging.listen();
    const agent = makeAgent(21, {
      controllerUrl: pingUrl,
      enrollmentToken: 'pk_enr_ping',
      timing: { ...fastTiming, offlineAfterMs: 300 },
    });
    try {
      const first = once(agent, 'connected');
      await agent.start();
      await first;
      let dropped = false;
      agent.on('disconnected', () => (dropped = true));
      await new Promise((r) => setTimeout(r, 1000));
      expect(dropped).toBe(false);
    } finally {
      await agent.stop();
      await pinging.close();
    }
  });
});
