// `pnpm deploy:controller` against a stand-in for Docker: a program that keeps the tags of the local
// images and of the registry in a file. The controller's host may use the same Docker (a mounted
// socket), so its scheduled `docker compose pull` can move the local `latest` at any moment; the
// stand-in does that before every push.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repo } from '../scripts/local-config.ts';

const IMAGE = 'registry.example.com/panelkeeper';

/** Which build each tag is, in the local Docker and in the registry. */
interface Tags {
  local: Record<string, string>;
  registry: Record<string, string>;
}

const FAKE_DOCKER = `#!${process.execPath}
const fs = require('node:fs');
const file = process.env.FAKE_DOCKER_STATE;
const tags = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(tags));
const fail = (why) => { console.error(why); process.exit(1); };
const args = process.argv.slice(2);
const after = (flag) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
const command = args.slice(0, args[0] === 'buildx' ? (args[1] === 'imagetools' ? 3 : 2) : 1).join(' ');
if (command === 'buildx build') {
  const build = after('--build-arg')[0].replace('PK_BUILD=', '');
  for (const tag of after('-t')) tags.local[tag] = build;
  save();
} else if (command === 'push') {
  tags.local['${IMAGE}:latest'] = tags.registry['${IMAGE}:latest']; // the host's scheduled pull
  const tag = args.at(-1);
  if (!tags.local[tag]) fail('no such image: ' + tag);
  tags.registry[tag] = tags.local[tag];
  save();
} else if (command === 'buildx imagetools inspect') {
  if (!tags.registry[args.at(-1)]) fail('not found: ' + args.at(-1));
} else if (command === 'buildx imagetools create') {
  const from = tags.registry[args.at(-1)];
  if (!from) fail('not found: ' + args.at(-1));
  for (const tag of after('-t')) tags.registry[tag] = from;
  save();
} else if (command === 'run') {
  const stopped = file + '.' + after('--name')[0];
  setInterval(() => fs.existsSync(stopped) && process.exit(0), 50);
} else if (command === 'stop') {
  fs.writeFileSync(file + '.' + args.at(-1), '');
} else if (command !== 'ps' && command !== 'exec') {
  fail('unexpected: docker ' + args.join(' '));
}
`;

// The stand-in is found on the PATH by its first line, which Windows doesn't do.
describe.skipIf(process.platform === 'win32')('deploy:controller', () => {
  let dir: string;
  let state: string;
  let controller: Server;
  const tags = () => JSON.parse(readFileSync(state, 'utf8')) as Tags;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pk-deploy-'));
    state = join(dir, 'tags.json');
    writeFileSync(join(dir, 'docker'), FAKE_DOCKER, { mode: 0o755 });
    const published = { [`${IMAGE}:old`]: 'old', [`${IMAGE}:latest`]: 'old' };
    writeFileSync(state, JSON.stringify({ local: { ...published }, registry: published }));
    // A controller that runs whatever the registry has as latest.
    controller = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, build: tags().registry[`${IMAGE}:latest`] }));
    });
    await new Promise<void>((done) => controller.listen(0, '127.0.0.1', done));
  });
  afterEach(async () => {
    await new Promise((done) => {
      controller.close(done);
      controller.closeAllConnections();
    });
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the script; one that waits for the wrong build is stopped, and fails. */
  const deploy = (...args: string[]) =>
    new Promise<{ ok: boolean; output: string }>((done) => {
      const { port } = controller.address() as AddressInfo;
      execFile(
        process.execPath,
        [
          ...['--conditions=panelkeeper-source', 'controller/scripts/deploy-controller.ts'],
          ...['--image', IMAGE, '--controller', `http://127.0.0.1:${port}`, ...args],
        ],
        {
          cwd: repo,
          timeout: 15_000,
          env: {
            ...process.env,
            PATH: `${dir}${delimiter}${process.env.PATH}`,
            FAKE_DOCKER_STATE: state,
          },
        },
        (err, stdout, stderr) => done({ ok: !err, output: stdout + stderr }),
      );
    });

  it('publishes the new build as latest while the host pulls the old one', async () => {
    const { ok, output } = await deploy();
    const { registry } = tags();
    const build = registry[`${IMAGE}:latest`]!;
    expect(build, output).toMatch(/^\d{8}-\d{6}-[0-9a-f]{7}(-dirty)?$/);
    expect(registry).toEqual({
      [`${IMAGE}:old`]: 'old',
      [`${IMAGE}:${build}`]: build,
      [`${IMAGE}:latest`]: build,
    });
    expect(ok, output).toBe(true);
    expect(output).toContain('--rollback old');
  }, 20_000);

  it('leaves latest alone in a dry run, also the local one', async () => {
    const { ok, output } = await deploy('--dry-run');
    expect(ok, output).toBe(true);
    expect(tags().registry).toEqual({ [`${IMAGE}:old`]: 'old', [`${IMAGE}:latest`]: 'old' });
    expect(tags().local[`${IMAGE}:latest`]).toBe('old');
  }, 20_000);

  it('puts an earlier build back', async () => {
    const before = tags();
    before.registry[`${IMAGE}:latest`] = before.registry[`${IMAGE}:new`] = 'new';
    writeFileSync(state, JSON.stringify(before));
    const { ok, output } = await deploy('--rollback', 'old');
    expect(ok, output).toBe(true);
    expect(tags().registry[`${IMAGE}:latest`]).toBe('old');
  }, 20_000);
});
