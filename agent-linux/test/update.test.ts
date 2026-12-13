import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Credentials } from '@panelkeeper/agent-core';
import { pathsFromEnv, type Paths } from '../src/paths.ts';
import { UpdateClient } from '../src/update.ts';

let root: string;
let paths: Paths;
let server: Server;
let base: string;
let auth: string | undefined;
let client: UpdateClient;
const body = Buffer.from('a package');
const params = {
  version: '0.3.0',
  url: '',
  sha256: createHash('sha256').update(body).digest('hex'),
  signature: 'c2ln',
};
const none = () => undefined;
const state = (name: string) => join(paths.state, name);
const result = (r: object) =>
  writeFileSync(join(paths.updater, 'result.json'), JSON.stringify({ error: null, ...r }));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pk-update-'));
  paths = pathsFromEnv({ PK_ROOT: root });
  for (const dir of [paths.state, paths.updater, join(paths.opt, 'lib')])
    mkdirSync(dir, { recursive: true });
  auth = undefined;
  server = createServer((req, res) => {
    auth = req.headers.authorization;
    if (req.url === '/elsewhere') {
      res.writeHead(302, { location: `${base}/ok` }).end();
      return;
    }
    res.writeHead(req.url === '/ok' ? 200 : 404).end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  params.url = `${base}/ok`;
  client = new UpdateClient({
    paths,
    controllerUrl: base,
    credentials: () => ({ deviceId: 'dev_1', deviceSecret: 's3cret' }) as Credentials,
    pollMs: 10,
  });
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  rmSync(root, { recursive: true, force: true });
});

describe('updating', () => {
  it('needs the updater to be installed', async () => {
    expect(await client.available()).toBe(false);
    writeFileSync(join(paths.opt, 'lib/update.py'), '');
    expect(await client.available()).toBe(true);
  });

  it('downloads with its own credentials and asks the updater to install', async () => {
    await client.update(params, none);
    expect(auth).toBe('Bearer dev_1:s3cret');
    expect(readFileSync(state('update.tar.gz'))).toEqual(body);
    expect(JSON.parse(readFileSync(state('update-request.json'), 'utf8'))).toEqual({
      version: '0.3.0',
      sha256: params.sha256,
      signature: 'c2ln',
    });
  });

  it.each([
    ['a damaged download', () => ({ sha256: 'a'.repeat(64) }), 'damaged'],
    ['a missing file', () => ({ url: `${base}/nope` }), '404'],
    ['a redirect', () => ({ url: `${base}/elsewhere` }), 'fetch failed'],
  ])('asks for nothing after %s', async (_what, over, error) => {
    await expect(client.update({ ...params, ...over() }, none)).rejects.toThrow(error);
    for (const f of ['update-request.json', 'update.tar.gz', 'update.tar.gz.partial'])
      expect(existsSync(state(f))).toBe(false);
    await client.update(params, none); // and can try again
  });

  it('sends its secret to its own controller only', async () => {
    const url = `http://localhost:${new URL(base).port}/ok`;
    await expect(client.update({ ...params, url }, none)).rejects.toThrow('not on this controller');
    expect(auth).toBeUndefined();
  });

  it('does one update at a time, until the updater refuses', async () => {
    const refused = new Promise<void>((r) => void client.update(params, r));
    await expect(client.update(params, none)).rejects.toThrow('already updating');
    while (!existsSync(state('update-request.json'))) await new Promise((r) => setTimeout(r, 5));
    result({ id: '1', version: '0.3.0', ok: false, error: 'the signature is not right' });
    await refused;
    await new Promise((r) => setTimeout(r, 20));
    await client.update(params, none);
  });
});

describe('reporting', () => {
  it('says which version the controller accepted', async () => {
    await client.accepted('0.3.0');
    expect(JSON.parse(readFileSync(state('running.json'), 'utf8'))).toEqual({ version: '0.3.0' });
  });

  it('reports a failure once', async () => {
    expect(await client.unreportedFailure()).toBeNull();
    result({ id: '1', version: '0.3.0', ok: false, error: 'it did not connect' });
    const failure = await client.unreportedFailure();
    expect(failure).toEqual({ id: '1', version: '0.3.0', error: 'it did not connect' });
    await client.markReported(failure!.id);
    expect(await client.unreportedFailure()).toBeNull();
    result({ id: '2', version: '0.3.0', ok: false, error: 'again' });
    expect((await client.unreportedFailure())?.error).toBe('again');
  });

  it('has nothing to say about an update that worked', async () => {
    result({ id: '1', version: '0.3.0', ok: true });
    expect(await client.unreportedFailure()).toBeNull();
  });
});
