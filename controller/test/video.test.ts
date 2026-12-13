// Live video for Homey, with ffmpeg as the player. Needs ffmpeg; CI always runs it.
import { execFile, spawnSync } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FakeAgentOptions } from '@panelkeeper/simulator';
import { readMjpegFrames, startEnv, until, type TestEnv } from './helpers.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

let env: TestEnv;
beforeEach(async () => {
  env = await startEnv({ rtspPort: 0 });
});
afterEach(() => env.close());

const started = async (opts: Partial<FakeAgentOptions> = {}) => {
  const a = env.agent(1, { enrollmentToken: await env.enrollToken(), ...opts });
  const ready = new Promise((r) => a.once('config', r));
  await a.start();
  await ready;
  return a;
};
const ask = (id: string, json: object = {}) =>
  env.api(`/api/v1/devices/${id}/video`, { method: 'POST', json });
const urlFor = async (id: string) => ((await (await ask(id)).json()) as { url: string }).url;

/** Plays a few frames; resolves with the player's error output, empty if all went well. */
const play = (url: string, frames = 5) =>
  new Promise<string>((resolve) => {
    execFile(
      'ffmpeg',
      ['-v', 'error', '-rtsp_transport', 'tcp', '-i', url, '-frames:v', String(frames)].concat([
        '-f',
        'null',
        '-',
      ]),
      { timeout: 15_000 },
      (err, _out, stderr) => resolve(err ? err.message + stderr : ''),
    );
  });

const open: Socket[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.destroy();
});
const rtsp = (url: string) => {
  const { hostname, port } = new URL(url);
  const socket = connect(Number(port), hostname);
  open.push(socket);
  let text = '';
  let cseq = 0;
  socket.on('data', (d) => (text += d.toString('latin1')));
  socket.on('error', () => undefined);
  return {
    socket,
    async request(method: string, target = url, headers = '') {
      const n = ++cseq;
      socket.write(`${method} ${target} RTSP/1.0\r\nCSeq: ${n}\r\n${headers}\r\n`);
      const found = await until(
        () => new RegExp(`RTSP/1.0 (\\d+)[^\\r]*\\r\\nCSeq: ${n}\\r\\n`).exec(text),
        8000,
        `${method} answer`,
      );
      return Number(found[1]);
    },
  };
};

describe('asking for live video', () => {
  it('gives an address that cannot be guessed', async () => {
    const a = await started();
    const url = new URL(await urlFor(a.deviceId!));
    expect(url.protocol).toBe('rtsp:');
    expect(url.hostname).toBe('127.0.0.1');
    expect(url.pathname).toMatch(/^\/[\w-]{43}$/);
    const listed = (await (await env.api('/api/v1/devices')).json()) as {
      devices: { video: boolean }[];
    };
    expect(listed.devices[0]!.video).toBe(true);
  });

  it('needs a token, a camera that exists, and a tablet that is online', async () => {
    const a = await started();
    const path = `/api/v1/devices/${a.deviceId}/video`;
    expect((await env.api(path, { method: 'POST', token: null })).status).toBe(401);
    expect((await ask(a.deviceId!, { cameraId: 'nope' })).status).toBe(400);
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!));
    expect((await ask(a.deviceId!)).status).toBe(409);
  });

  it('is refused for a tablet without a camera', async () => {
    const a = await started({ camera: false });
    expect((await ask(a.deviceId!)).status).toBe(400);
  });

  it('is off unless a port is set', async () => {
    const off = await startEnv();
    try {
      const res = await off.api('/api/v1/devices/x/video', { method: 'POST', json: {} });
      expect(res.status).toBe(404);
      expect(off.c.video).toBeNull();
    } finally {
      await off.close();
    }
  });
});

describe('the RTSP server', () => {
  it('refuses unknown addresses, UDP and nonsense', async () => {
    const a = await started();
    const url = await urlFor(a.deviceId!);
    const c = rtsp(url);
    expect(await c.request('OPTIONS')).toBe(200);
    expect(await c.request('DESCRIBE', new URL('/wrong', url).href)).toBe(404);
    expect(await c.request('PLAY')).toBe(455);
    expect(await c.request('RECORD')).toBe(501);
    expect(await c.request('SETUP', url + '/video', 'Transport: RTP/AVP;unicast\r\n')).toBe(461);
    expect(env.c.relay.activeStreams()).toEqual([]);

    const bad = rtsp(url);
    bad.socket.write('x'.repeat(20_000));
    await until(() => bad.socket.destroyed, 3000, 'hang-up');
  });
});

describe('PK_RTSP_ALLOW', () => {
  const answers = async (rtspAllow: string[]) => {
    const only = await startEnv({ rtspPort: 0, rtspAllow });
    try {
      const port = only.c.video!.port;
      const socket = connect(port, '127.0.0.1');
      open.push(socket);
      socket.on('error', () => undefined);
      let text = '';
      socket.on('data', (d) => (text += d.toString('latin1')));
      socket.write('OPTIONS * RTSP/1.0\r\nCSeq: 1\r\n\r\n');
      await until(
        () => text.includes('\r\n\r\n') || socket.destroyed,
        3000,
        'an answer or a hang-up',
      );
      return text.startsWith('RTSP/1.0 200');
    } finally {
      await only.close();
    }
  };

  it('hangs up on an address it does not list', async () => {
    expect(await answers(['192.0.2.1', '10.0.0.0/8'])).toBe(false);
  });

  it('answers one it does, also as a range', async () => {
    expect(await answers(['192.0.2.1', '127.0.0.0/8'])).toBe(true);
    expect(await answers(['127.0.0.1'])).toBe(true);
  });
});

describe.skipIf(!hasFfmpeg && !process.env.CI)('watching', () => {
  it('plays, and the camera stops afterwards', async () => {
    const a = await started();
    expect(await play(await urlFor(a.deviceId!))).toBe('');
    await until(() => env.c.relay.activeStreams().length === 0, 5000, 'camera off');
  }, 30_000);

  it('shares one camera stream between viewers, and lets one join later', async () => {
    const a = await started();
    const url = await urlFor(a.deviceId!);
    const first = play(url, 60);
    await until(() => env.c.relay.activeStreams().length === 1, 5000, 'stream');
    expect(await play(await urlFor(a.deviceId!))).toBe('');
    expect(env.c.relay.activeStreams()).toHaveLength(1);
    expect(env.c.relay.activeStreams()[0]!.viewers).toBe(1);
    expect(await first).toBe('');
  }, 40_000);

  it('stops the camera for a viewer that leaves while it starts', async () => {
    const a = await started();
    const url = await urlFor(a.deviceId!);
    const c = rtsp(url);
    c.socket.write(`DESCRIBE ${url} RTSP/1.0\r\nCSeq: 1\r\n\r\n`);
    await until(() => env.c.relay.activeStreams().length === 1, 5000, 'stream');
    c.socket.destroy();
    await until(() => env.c.relay.activeStreams().length === 0, 5000, 'camera off');
  }, 20_000);

  it('hangs up when the tablet goes away', async () => {
    const a = await started();
    const url = await urlFor(a.deviceId!);
    const c = rtsp(url);
    expect(await c.request('DESCRIBE')).toBe(200);
    const interleaved = 'Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n';
    expect(await c.request('SETUP', url + '/video', interleaved)).toBe(200);
    expect(await c.request('PLAY')).toBe(200);
    await a.stop();
    await until(() => c.socket.destroyed, 5000, 'hang-up');
    expect(await rtsp(url).request('DESCRIBE')).toBe(503);
  }, 20_000);
});

describe.skipIf(!hasFfmpeg && !process.env.CI)('a tablet that encodes video itself', () => {
  const encoder = (id: string, value: string) =>
    env.api(`/api/v1/devices/${id}/config`, {
      method: 'PATCH',
      json: { video: { encoder: value } },
    });
  /** Plays, and says which codec the tablet sent meanwhile. */
  const codecsOf = async (url: string) => {
    const seen = new Set<string>();
    const timer = setInterval(
      () => env.c.relay.activeStreams().forEach((s) => seen.add(s.codec)),
      20,
    );
    const error = await play(url);
    clearInterval(timer);
    return { error, seen: [...seen] };
  };

  it('sends H.264', async () => {
    const a = await started({ h264: true });
    const url = await urlFor(a.deviceId!);
    expect(await codecsOf(url)).toEqual({ error: '', seen: ['h264'] });
    await until(() => env.c.relay.activeStreams().length === 0, 5000, 'camera off');
  }, 30_000);

  it('can be told not to', async () => {
    const a = await started({ h264: true });
    expect((await encoder(a.deviceId!, 'controller')).status).toBe(200);
    const url = await urlFor(a.deviceId!);
    expect(await codecsOf(url)).toEqual({ error: '', seen: ['jpeg'] });
  }, 30_000);

  it('gets help if its encoder turns out not to work', async () => {
    const a = await started({ capabilities: (all) => [...all, 'camera.h264'] });
    const url = await urlFor(a.deviceId!);
    expect((await codecsOf(url)).error).toBe('');
    await encoder(a.deviceId!, 'tablet');
    await until(() => env.c.relay.activeStreams().length === 0, 5000, 'camera off');
    expect(await rtsp(url).request('DESCRIBE')).toBe(503);
  }, 30_000);

  it('gets help if it sends nothing', async () => {
    const a = await started({ h264: true });
    // As if every frame were lost on the way.
    const watch = env.c.relay.watch.bind(env.c.relay);
    env.c.relay.watch = (id, source, opts, onFrame, onEnd, actor) =>
      watch(id, source, opts, opts.codec === 'h264' ? () => undefined : onFrame, onEnd, actor);
    const { error, seen } = await codecsOf(await urlFor(a.deviceId!));
    expect(error).toBe('');
    expect(seen.sort()).toEqual(['h264', 'jpeg']);
  }, 30_000);

  it('can watch on the admin page and in Homey at once', async () => {
    const a = await started({ h264: true });
    const abort = new AbortController();
    const res = await env.api(`/api/v1/devices/${a.deviceId}/camera.mjpeg`, {
      signal: abort.signal,
    });
    expect(await play(await urlFor(a.deviceId!))).toBe('');
    expect((await readMjpegFrames(res, 3)).length).toBeGreaterThanOrEqual(3);
    abort.abort();
  }, 30_000);

  it('is never asked for H.264 if it cannot', async () => {
    const a = await started();
    await encoder(a.deviceId!, 'tablet');
    expect(await rtsp(await urlFor(a.deviceId!)).request('DESCRIBE')).toBe(503);
    expect(env.c.relay.activeStreams()).toEqual([]);
  }, 30_000);
});

describe('the encoder setting', () => {
  it('is automatic, also for tablets from before it existed', async () => {
    const a = await started();
    const row = env.c.store.getConfig(a.deviceId!)!;
    expect(row.config.video).toEqual({ encoder: 'auto' });
    const old = structuredClone(row.config);
    delete old.video;
    env.c.store.putConfig(a.deviceId!, row.version, old);
    expect(env.c.store.getConfig(a.deviceId!)!.config.video).toEqual({ encoder: 'auto' });
  });
});
