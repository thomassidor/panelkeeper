// The event stream against a controller that misbehaves; app.test.ts has the real one.
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sleep, until } from '../../controller/test/helpers.ts';
import { ControllerClient } from '../lib/controller.ts';
import { Panels } from '../lib/panels.ts';

interface Fake {
  url: string;
  /** /events requests so far. */
  streams: number;
  /** Of those, the ones still open. */
  open: number;
  close: () => Promise<void>;
}

let fake: Fake;
let panels: Panels;

/** A controller whose /events and /devices answer as given. */
async function controller(
  events: (res: ServerResponse) => void,
  devices: (res: ServerResponse) => void,
): Promise<Fake> {
  const server = createServer((req, res) => {
    if (req.url === '/api/v1/events') {
      state.streams++;
      state.open++;
      res.on('close', () => state.open--);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      events(res);
    } else devices(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const state: Fake = {
    url: `http://127.0.0.1:${port}`,
    streams: 0,
    open: 0,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(() => r()));
    },
  };
  return state;
}

const start = (timing: Partial<Panels['timing']> = {}) => {
  panels = new Panels(
    () => {},
    (key) => key,
  );
  Object.assign(panels.timing, { retryMs: 10, ...timing });
  panels.configure({ url: fake.url, token: 'x' });
};
const noPanels = (res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"devices":[]}');
};

afterEach(async () => {
  panels.configure(null);
  await fake.close();
});

describe('the event stream', () => {
  it('is closed when the panels cannot be fetched', async () => {
    fake = await controller(
      (res) => res.write(': connected\n\n'),
      (res) => res.writeHead(500).end(),
    );
    start();
    await until(() => fake.streams >= 5, 3000, 'reconnects');
    await until(() => fake.open <= 1, 1000, 'streams closed');
    expect(panels.connected).toBe(false);
  });

  it('backs off from a controller that ends it at once', async () => {
    fake = await controller((res) => res.end(), noPanels);
    start();
    await sleep(400);
    // 10, 20, 40, 80, 160 ms apart, give or take a fifth; without backing off, dozens.
    expect(fake.streams).toBeLessThanOrEqual(7);
  });

  it('resumes from where it connected if it drops before the first event', async () => {
    const asked: unknown[] = [];
    fake = await controller((res) => {
      asked.push(res.req.headers['last-event-id']);
      res.end(': connected\nid: abc-7\n\n');
    }, noPanels);
    start();
    await sleep(400);
    expect(asked.slice(0, 2)).toEqual([undefined, 'abc-7']);
    // The id is no event: the backoff goes on.
    expect(fake.streams).toBeLessThanOrEqual(7);
  });

  it('starts backing off afresh once it brought an event', async () => {
    fake = await controller((res) => res.end('event: resync\ndata: {}\n\n'), noPanels);
    start();
    await sleep(400);
    expect(fake.streams).toBeGreaterThanOrEqual(10);
  });

  it('starts backing off afresh once it lasted a while', async () => {
    fake = await controller((res) => {
      res.write(': connected\n\n');
      setTimeout(() => res.end(), 60);
    }, noPanels);
    start({ steadyMs: 20 });
    await sleep(800);
    // About 75 ms apart; without starting over 70, 80, 100, 140, 220 ms.
    expect(fake.streams).toBeGreaterThanOrEqual(8);
  });
});

describe('after a gap', () => {
  const panel = (online: boolean, level: number) => ({
    id: 'p1',
    name: 'Hall',
    platform: 'linux',
    online,
    capabilities: [],
    cameras: [],
    state: { battery: { level } },
  });
  const answer = (res: ServerResponse, ...devices: object[]) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ devices }));
  };
  const patch = (ts: number, level: number) =>
    `id: x-${level}\nevent: device.state\ndata: ${JSON.stringify({
      deviceId: 'p1',
      ts: new Date(ts).toISOString(),
      patch: { battery: { level } },
    })}\n\n`;

  it('skips state reports from before it: the panels just fetched have them', async () => {
    const levels: unknown[] = [];
    fake = await controller(
      (res) => {
        res.write(patch(Date.now() - 5000, 10));
        res.write(patch(Date.now() + 1000, 79));
      },
      (res) => answer(res, panel(true, 80)),
    );
    start();
    panels.on('change', () => levels.push(panels.get('p1')?.state?.battery?.level));
    await until(() => levels.includes(79), 3000, 'the new report');
    expect(levels).not.toContain(10);
  });

  it('gives panels time to find the controller again, and counts nothing while it is away', async () => {
    let online = true;
    let stream: ServerResponse | null = null;
    fake = await controller(
      (res) => {
        stream = res;
        res.write(': connected\n\n');
      },
      (res) => answer(res, panel(online, 50)),
    );
    const offline: string[] = [];
    start({ graceMs: 100, graceAfterGapMs: 600, downMs: 20, retryMs: 200, retryMaxMs: 200 });
    panels.on('offline', (id) => offline.push(id));
    await until(() => panels.connected === true && stream !== null, 3000, 'connected');

    // The panel goes, and the controller right after it.
    online = false;
    const gone = { deviceId: 'p1', ts: new Date().toISOString() };
    stream!.write(`event: device.offline\ndata: ${JSON.stringify(gone)}\n\n`);
    await sleep(40);
    stream!.end();
    await until(() => fake.streams === 2, 3000, 'connected again');
    await sleep(300); // past graceMs, twice over
    expect(offline).toEqual([]);
    await until(() => offline.length === 1, 3000, 'offline after all');
  });
});

describe('a refused token', () => {
  it('is told apart from a controller that cannot be reached, at once', async () => {
    let refuse = false;
    let stream: ServerResponse | null = null;
    const server = createServer((req, res) => {
      if (refuse) return void res.writeHead(401).end('{}');
      if (req.url !== '/api/v1/events') return noPanels(res);
      stream = res.writeHead(200, { 'content-type': 'text/event-stream' });
      stream.write(': connected\n\n');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const close = () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    };
    const { port } = server.address() as AddressInfo;
    fake = { url: `http://127.0.0.1:${port}`, streams: 0, open: 0, close: () => Promise.resolve() };
    start({ retryMaxMs: 50 }); // downMs stays 20 s
    await until(() => panels.connected === true && stream !== null, 3000, 'connected');

    refuse = true; // revoked: the controller ends its streams, and refuses the next one
    stream!.end();
    await until(() => panels.problem('p1') === 'problem.refused', 3000, 'refused');
    expect(panels.connected).toBe(false);

    refuse = false;
    await until(() => panels.connected === true, 3000, 'connected again');
    expect(panels.problem('p1')).toBe('problem.removed');

    refuse = true;
    stream!.end();
    await until(() => panels.problem('p1') === 'problem.refused', 3000, 'refused again');
    await close();
    await until(() => panels.problem('p1') === 'problem.unreachable', 3000, 'unreachable');
  });
});

describe('the client', () => {
  it('is there once set up; before that, using it asks to set up first', async () => {
    fake = await controller((res) => res.write(': connected\n\n'), noPanels);
    start();
    expect(panels.requireClient()).toBe(panels.client);
    panels.configure(null);
    expect(() => panels.requireClient()).toThrow('error.setupFirst');
  });

  it('keeps its stream when given the same controller again', async () => {
    fake = await controller((res) => res.write(': connected\n\n'), noPanels);
    start();
    await until(() => panels.connected === true, 3000, 'connected');
    const client = panels.client;
    panels.configure({ url: fake.url, token: 'x' });
    expect(panels.client).toBe(client);
    expect(panels.connected).toBe(true);
    await sleep(100);
    expect(fake.streams).toBe(1);
    panels.configure({ url: fake.url, token: 'y' });
    expect(panels.client).not.toBe(client);
  });

  it('escapes the ids it puts in addresses', async () => {
    const asked: string[] = [];
    fake = await controller(
      (res) => res.end(),
      (res) => {
        if (res.req.url !== '/api/v1/devices') asked.push(res.req.url!);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      },
    );
    start();
    const client = new ControllerClient({ url: fake.url, token: 'x' }, (key) => key);
    await client.rename('a/b?c', 'Hall');
    await client.command('a/b?c', 'kiosk.reload');
    expect(asked).toEqual(['/api/v1/devices/a%2Fb%3Fc', '/api/v1/devices/a%2Fb%3Fc/commands']);
  });
});
