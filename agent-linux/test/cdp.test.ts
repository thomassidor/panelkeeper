// The DevTools client on its own, against a Chrome that is still starting up.
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { CdpClient } from '../src/cdp.ts';

let server: Server;
const held: Duplex[] = [];

/** Lists one page target; `answer` decides whether its WebSocket handshake is ever answered. */
async function chrome(answer: () => boolean): Promise<string> {
  const wss = new WebSocketServer({ noServer: true });
  server = createServer((req, res) => {
    const port = (server.address() as { port: number }).port;
    res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/p` }]));
  });
  server.on('upgrade', (req, sock, head) => {
    if (answer()) wss.handleUpgrade(req, sock, head, () => undefined);
    else held.push(sock); // accepted, never answered
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

afterEach(async () => {
  for (const s of held.splice(0)) s.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

describe('CdpClient', () => {
  it('gives up on a handshake Chrome never answers, so the caller can try again', async () => {
    // Seen on the Venue after a kiosk restart with the screen rotated: the agent waited forever.
    let answers = false;
    const cdp = new CdpClient(await chrome(() => answers), { timeoutMs: 200 });
    await expect(cdp.connect()).rejects.toThrow();
    expect(cdp.connected).toBe(false);
    answers = true;
    await cdp.connect();
    expect(cdp.connected).toBe(true);
    cdp.close();
  });
});
