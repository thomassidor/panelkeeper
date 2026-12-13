import { readFileSync } from 'node:fs';
import net from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  errorPageUrl,
  markSvg,
  plainLoadError,
  retryText,
  startLocalUi,
  type LocalStatus,
} from '../src/localui.ts';

const status: LocalStatus = {
  name: 'Hallway <3',
  status: 'Connecting to the controller…',
  detail: '',
  ip: '192.0.2.12',
  controllerUrl: 'https://panelkeeper.example',
};
let server: Server;
let base: string;
beforeAll(async () => {
  server = await startLocalUi(() => status, 0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});
afterAll(() => new Promise((r) => server.close(r)));

describe('the local server', () => {
  it('answers only to its own names, and survives an address that does not parse', async () => {
    const { port } = new URL(base);
    const raw = (target: string, host: string) =>
      new Promise<string>((resolve) => {
        const s = net.connect(Number(port), '127.0.0.1', () =>
          s.end(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
        );
        let out = '';
        s.on('data', (d: Buffer) => (out += d.toString()));
        s.on('close', () => resolve(out.split('\r\n')[0]!));
        s.on('error', () => resolve(out));
      });
    expect(await raw('/status', 'rebound.example:8471')).toMatch(/ 421 /);
    expect(await raw('http://[/status', `127.0.0.1:${port}`)).toMatch(/ 400 /);
    expect(await raw('/status', `localhost:${port}`)).toMatch(/ 200 /);
    expect((await fetch(`${base}status`)).status).toBe(200);
  });
});

describe('the panel’s own pages (docs/design.md §6)', () => {
  it('says why a page failed in plain words, like the Android app', () => {
    expect(plainLoadError('net::ERR_NAME_NOT_RESOLVED')).toBe("The page's address wasn't found.");
    expect(plainLoadError('net::ERR_CONNECTION_REFUSED')).toBe("The server didn't answer.");
    expect(plainLoadError('net::ERR_CONNECTION_TIMED_OUT')).toBe("The server didn't answer.");
    expect(plainLoadError('net::ERR_INTERNET_DISCONNECTED')).toBe('The tablet has no network.');
    expect(plainLoadError('net::ERR_CERT_AUTHORITY_INVALID')).toBe(
      "The page's certificate isn't trusted.",
    );
    expect(plainLoadError('HTTP 503')).toBe('The server had a problem (HTTP 503).');
    expect(plainLoadError('net::ERR_FAILED')).toBe('Something went wrong while loading it.');
    expect(retryText(30)).toBe('Trying again in 30 s.');
    expect(retryText(0)).toBe("It won't try again by itself.");
  });

  it('draws the same mark as assets/brand/mark.svg', () => {
    const source = readFileSync(new URL('../../assets/brand/mark.svg', import.meta.url), 'utf8');
    const paths = (svg: string) => [...svg.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);
    expect(paths(markSvg())).toEqual(paths(source));
  });

  it('shows the name, escaped, with a pulsing mark while connecting', async () => {
    const html = await (await fetch(base)).text();
    expect(html).toContain('Hallway &#60;3');
    expect(html).toContain('<main id="main" class="pulse">');
    expect(html).toContain('background:#0B181D');
    expect(html).toContain('192.0.2.12');
  });

  it('shows the mark unlit when something is wrong', async () => {
    status.status = 'Not set up';
    const html = await (await fetch(base)).text();
    status.status = 'Connecting to the controller…';
    expect(html).toContain('<main id="main" class="">');
    expect(html).toContain('fill="#3A4E55"');
  });

  it('serves an error page with the reason, the address and Try now', async () => {
    const url = errorPageUrl(
      base,
      'https://dash.example/k?a=<b>',
      'net::ERR_NAME_NOT_RESOLVED',
      30,
    );
    expect(url.startsWith(`${base}error?`)).toBe(true);
    const html = await (await fetch(url)).text();
    expect(html).toContain("Can't load the page");
    expect(html).toContain('The page&#39;s address wasn&#39;t found. Trying again in 30 s.');
    expect(html).toContain('dash.example/k?a=&#60;b&#62;');
    expect(html).toContain("window.pkRetry('')");
    expect(html).not.toContain('<b>');
  });
});
