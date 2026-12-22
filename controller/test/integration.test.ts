// docs/03-controller.md §7: the controller against an in-memory database and 3 simulated agents.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CloseCode, type CmdMessage } from '@panelkeeper/protocol';
import type { FakeAgent } from '@panelkeeper/simulator';
import { readMjpegFrames, sleep, sseReader, startEnv, until, type TestEnv } from './helpers.ts';

let env: TestEnv;
let a1: FakeAgent, a2: FakeAgent, a3: FakeAgent;

const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;

beforeAll(async () => {
  env = await startEnv();
});
afterAll(async () => {
  await env.close();
});

describe('enroll → connect → config', () => {
  it('enrolls 3 agents with one multi-use token and sees them online', async () => {
    const token = await env.enrollToken('linux', 3);
    a1 = env.agent(1, { enrollmentToken: token });
    a2 = env.agent(2, {
      enrollmentToken: token,
      camera: false,
      capabilities: (all) => all.filter((c) => c !== 'input'),
    });
    a3 = env.agent(3, {
      enrollmentToken: token,
      cameras: [
        { id: 'video0', label: 'Front', maxWidth: 1280 },
        { id: 'video2', label: 'Rear', maxWidth: 1280 },
      ],
    });
    const configs = [a1, a2, a3].map((a) => new Promise((r) => a.once('config', r)));
    await Promise.all([a1, a2, a3].map((a) => a.start()));
    await Promise.all(configs);

    const { devices } = await json<{ devices: { id: string; name: string; online: boolean }[] }>(
      await env.api('/api/v1/devices'),
    );
    expect(devices.map((d) => d.name)).toEqual(['sim-1', 'sim-2', 'sim-3']);
    expect(devices.every((d) => d.online)).toBe(true);

    // A fourth enrollment with the same token is refused.
    await expect(env.agent(4, { enrollmentToken: token }).enroll()).rejects.toThrow(
      /410 token_expired_or_used/,
    );
  });

  it('sends a complete default config with the welcome page as kiosk URL', () => {
    expect(a1.config?.name).toBe('sim-1');
    expect(a1.config?.kiosk.url).toBe(`${env.url}/welcome`);
    expect(a1.config?.timezone).toBe('Europe/Berlin');
  });

  it('stores state and the reported capabilities', async () => {
    await until(() => env.c.store.getState(a1.deviceId!)?.kiosk.url, 2000, 'state');
    const d = await json<{
      capabilities: string[];
      state: { network: { ip: string } };
      config: unknown;
    }>(await env.api(`/api/v1/devices/${a2.deviceId}`));
    expect(d.capabilities).not.toContain('camera');
    expect(d.state.network.ip).toBe('192.0.2.102');
    expect(d.config).toBeTruthy();
  });

  it('PATCH config merges, bumps the version, pushes it and records config.applied', async () => {
    const applied = new Promise<number>((r) => a1.once('config', (_c, v: number) => r(v)));
    const res = await env.api(`/api/v1/devices/${a1.deviceId}/config`, {
      method: 'PATCH',
      json: {
        kiosk: { url: 'https://my.homey.app/x' },
        display: { schedule: [{ from: '23:00', to: '06:30', brightness: 5 }] },
      },
    });
    expect(res.status).toBe(200);
    const body = await json<{
      configVersion: number;
      config: { kiosk: { url: string; zoom: number } };
    }>(res);
    expect(body.configVersion).toBe(2);
    expect(body.config.kiosk).toMatchObject({ url: 'https://my.homey.app/x', zoom: 1 });
    expect(await applied).toBe(2);
    await until(() => env.c.store.getConfig(a1.deviceId!)?.appliedVersion === 2, 2000, 'applied');
    expect(a1.state.kiosk.url).toBe('https://my.homey.app/x');
  });

  it('rejects an invalid config patch without changing anything', async () => {
    const res = await env.api(`/api/v1/devices/${a1.deviceId}/config`, {
      method: 'PATCH',
      json: { display: { brightness: 300 } },
    });
    expect(res.status).toBe(400);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe('invalid_config');
    expect(env.c.store.getConfig(a1.deviceId!)?.version).toBe(2);
  });
});

describe('command round-trip', () => {
  const cmd = (id: string, name: string, params: Record<string, unknown> = {}) =>
    env.api(`/api/v1/devices/${id}/commands`, { method: 'POST', json: { name, params } });

  it('returns the agent result and audits it', async () => {
    const res = await cmd(a1.deviceId!, 'display.setBrightness', { value: 33 });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true, data: { value: 33 } });
    const { entries } = await json<{ entries: { action: string; actor: string }[] }>(
      await env.api(`/api/v1/audit?deviceId=${a1.deviceId}&limit=5`),
    );
    expect(entries[0]).toMatchObject({ action: 'cmd:display.setBrightness', actor: 'api:tests' });
  });

  it('persist: true also updates the desired config', async () => {
    const before = env.c.store.getConfig(a1.deviceId!)!.version;
    expect(
      await json(
        await cmd(a1.deviceId!, 'kiosk.loadUrl', { url: 'https://example.org/', persist: true }),
      ),
    ).toMatchObject({ ok: true });
    const after = env.c.store.getConfig(a1.deviceId!)!;
    expect(after.version).toBe(before + 1);
    expect(after.config.kiosk.url).toBe('https://example.org/');
  });

  it('maps controller-side failures to HTTP errors', async () => {
    const code = async (res: Response) => [
      res.status,
      (await json<{ error: { code: string } }>(res)).error.code,
    ];
    expect(await code(await cmd(a1.deviceId!, 'display.setBrightness', { value: 101 }))).toEqual([
      400,
      'invalid_params',
    ]);
    expect(await code(await cmd(a1.deviceId!, 'nope.nope'))).toEqual([400, 'not_supported']);
    expect(await code(await cmd(a2.deviceId!, 'camera.snapshot'))).toEqual([400, 'not_supported']);
    expect(await code(await cmd('dev_nope', 'kiosk.reload'))).toEqual([404, 'not_found']);
  });

  it('passes agent-side errors through as ok: false', async () => {
    const admin = await env.admin(); // system.exec is the admin's alone
    expect(
      await json(
        await env.api(`/api/v1/devices/${a1.deviceId}/commands`, {
          method: 'POST',
          json: { name: 'system.exec', params: { cmd: ['id'], timeoutMs: 1000 } },
          ...admin,
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('passes touches and keys on in order, auditing where a touch starts but no text', async () => {
    const before = await json<{ entries: { id: number }[] }>(
      await env.api(`/api/v1/audit?deviceId=${a1.deviceId}&limit=1`),
    );
    const sent = [
      ['input.touch', { action: 'down', x: 0.1, y: 0.2 }],
      ['input.touch', { action: 'move', x: 0.3, y: 0.4 }],
      ['input.touch', { action: 'up', x: 0.5, y: 0.6 }],
      ['input.key', { text: 'hunter2' }],
      ['input.key', { key: 'Enter' }],
    ] as const;
    for (const [name, params] of sent)
      expect(await json(await cmd(a1.deviceId!, name, params))).toEqual({ ok: true, data: {} });
    expect(a1.inputs).toEqual(sent.map(([name, params]) => ({ name, params })));

    const { entries } = await json<{
      entries: { id: number; action: string; params: unknown }[];
    }>(await env.api(`/api/v1/audit?deviceId=${a1.deviceId}&limit=10`));
    const fresh = entries.filter((e) => e.id > before.entries[0]!.id).reverse();
    expect(fresh.map((e) => [e.action, e.params])).toEqual([
      ['cmd:input.touch', { action: 'down', x: 0.1, y: 0.2 }],
      ['cmd:input.key', { text: '(7 characters)' }],
      ['cmd:input.key', { key: 'Enter' }],
    ]);
    expect(JSON.stringify(entries)).not.toContain('hunter2');
  });

  it('refuses input to a device without the capability', async () => {
    const res = await cmd(a2.deviceId!, 'input.key', { key: 'Enter' });
    expect(res.status).toBe(400);
  });
});

describe('media', () => {
  it('serves a fresh screenshot and caches it for 2 s', async () => {
    let captures = 0;
    const count = (m: CmdMessage) => m.name === 'screen.capture' && captures++;
    a3.on('command', count);
    const r1 = await env.api(`/api/v1/devices/${a3.deviceId}/screen.jpg?maxWidth=320`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('content-type')).toBe('image/jpeg');
    const jpeg = Buffer.from(await r1.arrayBuffer());
    expect([jpeg[0], jpeg[1]]).toEqual([0xff, 0xd8]);
    await env
      .api(`/api/v1/devices/${a3.deviceId}/screen.jpg?maxWidth=320`)
      .then((r) => r.arrayBuffer());
    expect(captures).toBe(1);
    a3.off('command', count);
  });

  it('serves a camera snapshot', async () => {
    const r = await env.api(`/api/v1/devices/${a1.deviceId}/camera.jpg?maxWidth=160`);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer())[0]).toBe(0xff);
  });

  it('fans one agent stream out to several MJPEG viewers and stops it after they leave', async () => {
    const id = a1.deviceId!;
    const ctl1 = new AbortController();
    const ctl2 = new AbortController();
    const [v1, v2] = await Promise.all([
      env.api(`/api/v1/devices/${id}/screen.mjpeg?fps=10&maxWidth=160`, { signal: ctl1.signal }),
      env.api(`/api/v1/devices/${id}/screen.mjpeg?fps=10&maxWidth=160`, { signal: ctl2.signal }),
    ]);
    expect(v1.headers.get('content-type')).toMatch(/^multipart\/x-mixed-replace/);
    expect(v1.headers.get('x-accel-buffering')).toBe('no');
    const [f1, f2] = await Promise.all([readMjpegFrames(v1, 3), readMjpegFrames(v2, 3)]);
    expect(f1).toHaveLength(3);
    expect(f2).toHaveLength(3);
    expect(env.c.relay.activeStreams()).toEqual([
      expect.objectContaining({ deviceId: id, source: 'screen', viewers: 2 }),
    ]);
    expect(a1.activeStreams).toHaveLength(1);

    // Keepalives keep it running past the agent's 1 s keepalive timeout.
    await sleep(1200);
    expect(a1.activeStreams).toHaveLength(1);

    ctl1.abort();
    ctl2.abort();
    await until(() => env.c.relay.activeStreams().length === 0, 2000, 'relay stream to stop');
    await until(() => a1.activeStreams.length === 0, 2000, 'agent stream to stop');
  });

  it('drops a viewer who leaves while the stream is still starting', async () => {
    const id = a1.deviceId!;
    const sim = (a1 as unknown as { sim: { openStream: (...args: unknown[]) => Promise<unknown> } })
      .sim;
    const open = sim.openStream.bind(sim);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    sim.openStream = async (...args) => {
      await gate;
      return open(...args);
    };
    try {
      const ctl = new AbortController();
      const view = env
        .api(`/api/v1/devices/${id}/screen.mjpeg?fps=10&maxWidth=160`, { signal: ctl.signal })
        .catch(() => null);
      await until(() => env.c.relay.activeStreams().length === 1, 2000, 'stream to start');
      ctl.abort();
      await view;
      await sleep(100); // the controller sees the closed connection
      release();
      await until(() => env.c.relay.activeStreams().length === 0, 2000, 'relay stream to stop');
      await until(() => a1.activeStreams.length === 0, 2000, 'agent stream to stop');
    } finally {
      sim.openStream = open;
    }
  });

  it('streams each camera of a device separately; no cameraId means the first', async () => {
    const id = a3.deviceId!;
    const started: unknown[] = [];
    const record = (m: CmdMessage) =>
      m.name === 'camera.stream.start' && started.push(m.params.cameraId);
    a3.on('command', record);
    const ctl = new AbortController();
    const views = await Promise.all(
      ['', '&cameraId=video0', '&cameraId=video2'].map((q) =>
        env.api(`/api/v1/devices/${id}/camera.mjpeg?fps=10&maxWidth=160${q}`, {
          signal: ctl.signal,
        }),
      ),
    );
    const frames = await Promise.all(views.map((v) => readMjpegFrames(v, 2)));
    expect(frames.map((f) => f.length)).toEqual([2, 2, 2]);
    // One capture per camera: a camera can't be opened twice.
    expect(started.sort()).toEqual(['video0', 'video2']);
    expect(env.c.relay.activeStreams().map((s) => [s.cameraId, s.viewers])).toEqual(
      expect.arrayContaining([
        ['video0', 2],
        ['video2', 1],
      ]),
    );
    ctl.abort();
    a3.off('command', record);
    await until(() => a3.activeStreams.length === 0, 2000, 'agent streams to stop');
  });

  it('ends streams of a connection that a newer one replaces', async () => {
    const old = env.agent(5, { enrollmentToken: await env.enrollToken('linux') });
    const ready = new Promise((r) => old.once('config', r));
    await old.start();
    await ready;
    const id = old.deviceId!;
    const ctl = new AbortController();
    const view = await env.api(`/api/v1/devices/${id}/screen.mjpeg?fps=10&maxWidth=160`, {
      signal: ctl.signal,
    });
    await readMjpegFrames(view, 1);
    expect(env.c.relay.activeStreams().map((x) => x.deviceId)).toContain(id);

    const fresh = env.agent(5, { credentials: old.credentials });
    await fresh.start();
    await until(
      () => !env.c.relay.activeStreams().some((x) => x.deviceId === id),
      2000,
      'old stream to end',
    );
    expect(env.c.hub.isOnline(id)).toBe(true);
    ctl.abort();
    await fresh.stop();
    await old.stop();
  });

  it('refuses a camera the device does not have', async () => {
    const r = await env.api(`/api/v1/devices/${a3.deviceId}/camera.jpg?cameraId=nope`);
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ error: { code: 'invalid_params' } });
  });
});

describe('events (SSE)', () => {
  it('streams state patches and device events, and replays after Last-Event-ID', async () => {
    const ctl = new AbortController();
    const sse = sseReader(await env.api('/api/v1/events', { signal: ctl.signal }));
    await env.api(`/api/v1/devices/${a2.deviceId}/commands`, {
      method: 'POST',
      json: { name: 'display.setBrightness', params: { value: 12 } },
    });
    a2.touch();
    const state = await until(() =>
      sse.events.find((e) => e.event === 'device.state' && e.data.deviceId === a2.deviceId),
    );
    expect(state.data.patch).toMatchObject({ screen: { brightness: 12 } });
    const touch = await until(() =>
      sse.events.find((e) => e.event === 'device.event' && e.data.event === 'touch'),
    );
    sse.stop();
    ctl.abort();

    // Resume from the earlier of the two: the later one is replayed.
    const seq = (e: { id?: string }) => Number(e.id!.split('-')[1]);
    const [first, second] = seq(state) < seq(touch) ? [state, touch] : [touch, state];
    const ctl2 = new AbortController();
    const replay = sseReader(
      await env.api('/api/v1/events', {
        signal: ctl2.signal,
        headers: { 'last-event-id': first.id! },
      }),
    );
    await until(() => replay.events.find((e) => e.id === second.id), 2000, 'replayed event');
    expect(replay.events.find((e) => e.id === first.id)).toBeUndefined();
    replay.stop();
    ctl2.abort();

    // An unknown id (e.g. from before a restart) asks the client to resync.
    const ctl3 = new AbortController();
    const resync = sseReader(
      await env.api('/api/v1/events', {
        signal: ctl3.signal,
        headers: { 'last-event-id': 'deadbeef-5' },
      }),
    );
    const told = await until(() => resync.events.find((e) => e.event === 'resync'), 2000, 'resync');
    expect(told.id).toBe(env.c.bus.lastId); // or the next connection would be told again
    resync.stop();
    ctl3.abort();
  });

  it('says where it starts, so a client that drops before the first event can resume', async () => {
    const ctl = new AbortController();
    const res = await env.api('/api/v1/events', { signal: ctl.signal });
    const { lastId } = env.c.bus;
    const first = (await res.body!.getReader().read()) as { value: Uint8Array };
    expect(Buffer.from(first.value).toString()).toBe(`: connected\nid: ${lastId}\n\n`);
    ctl.abort();
    a2.touch();
    await until(() => env.c.bus.lastId !== lastId);
    const again = new AbortController();
    const replay = sseReader(
      await env.api('/api/v1/events', {
        signal: again.signal,
        headers: { 'last-event-id': lastId },
      }),
    );
    await until(() => replay.events.length > 0, 2000, 'the missed event');
    replay.stop();
    again.abort();
  });

  it('answers HEAD without starting a stream', async () => {
    const before = env.c.streams.size;
    for (const path of ['events', `devices/${a2.deviceId}/screen.mjpeg`]) {
      const res = await env.api(`/api/v1/${path}`, { method: 'HEAD' });
      expect(res.status, path).toBe(404);
    }
    expect(env.c.streams.size).toBeLessThanOrEqual(before); // earlier ones may still be closing
    expect(env.c.relay.activeStreams()).toEqual([]);
  });

  it('sends a renamed panel its new name, for its own screens', async () => {
    const sent = new Promise((r) => a2.once('config', (config) => r(config)));
    const path = `/api/v1/devices/${a2.deviceId}`;
    const { name } = (await (await env.api(path)).json()) as { name: string };
    await env.api(path, { method: 'PATCH', json: { name: 'Landing' } });
    expect(await sent).toMatchObject({ name: 'Landing' });
    const { config } = (await (await env.api(`${path}/config`)).json()) as { config: object };
    expect(config).toMatchObject({ name: 'Landing' });
    await env.api(path, { method: 'PATCH', json: { name } });
  });
});

describe('offline detection and revocation', () => {
  it('marks a hung device offline after missed pongs, and commands fail fast', async () => {
    const offline = new Promise((r) =>
      env.c.bus.subscribe(
        (e) => e.event.type === 'device.offline' && e.event.deviceId === a3.deviceId && r(e),
      ),
    );
    a3.freeze();
    await offline;
    const res = await env.api(`/api/v1/devices/${a3.deviceId}/commands`, {
      method: 'POST',
      json: { name: 'kiosk.reload', params: {} },
    });
    expect(res.status).toBe(409);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe('device_offline');
    await a3.stop();
  });

  it('revoking closes the socket with 4003 and the device is gone from the list', async () => {
    const closed = new Promise<number>((r) => a2.once('disconnected', (code: number) => r(code)));
    expect((await env.api(`/api/v1/devices/${a2.deviceId}`, { method: 'DELETE' })).status).toBe(
      204,
    );
    expect(await closed).toBe(CloseCode.AuthFailed);
    const { devices } = await json<{ devices: { id: string }[] }>(await env.api('/api/v1/devices'));
    expect(devices.map((d) => d.id)).not.toContain(a2.deviceId);
    await a2.stop();
  });
});
