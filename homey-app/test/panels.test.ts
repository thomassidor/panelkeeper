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
