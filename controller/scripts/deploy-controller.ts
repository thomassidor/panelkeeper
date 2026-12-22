// pnpm deploy:controller [--rollback <build>] [--dry-run] [--image <name>] [--controller <url>]
//                        [--platform linux/amd64]
//
// For running your own builds rather than the released image: builds the controller image from
// this checkout, committed or not, starts it once to see that it works, pushes it to your registry
// as <image>:<build>, makes that <image>:latest there, and waits until your controller runs it. That
// needs the controller's host to pull new images by itself (a scheduled `docker compose pull && docker
// compose up -d`, or Watchtower; deploy/README.md). --rollback publishes an earlier build again;
// --dry-run publishes nothing.
//
// --image and --controller can also be PK_DEPLOY_IMAGE and PK_CONTROLLER_URL in the environment or
// in deploy/local.env (gitignored). Pushing to ghcr.io uses the GitHub command line's sign-in;
// other registries need `docker login` first.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { formatPublicKey } from '@panelkeeper/protocol';
import { localSetting, repo } from './local-config.ts';

const DOCKER_DESKTOP = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';

const { values } = parseArgs({
  options: {
    rollback: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    image: { type: 'string' },
    controller: { type: 'string' },
    platform: { type: 'string', default: 'linux/amd64' },
  },
});

/** Runs a command and returns what it printed. */
function read(command: string, ...args: string[]): string {
  return execFileSync(command, args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Runs a command with its output on screen. */
function run(command: string, ...args: string[]): void {
  const { status, error } = spawnSync(command, args, {
    cwd: repo,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (error) throw error;
  if (status !== 0) throw new Error(`${command} ${args[0] ?? ''} failed`);
}

function succeeds(command: string, ...args: string[]): boolean {
  return spawnSync(command, args, { stdio: 'ignore' }).status === 0;
}

async function startDocker(): Promise<void> {
  if (succeeds('docker', 'ps')) return;
  if (process.platform !== 'win32' || !existsSync(DOCKER_DESKTOP)) {
    throw new Error('Docker is not running');
  }
  console.log('Starting Docker Desktop…');
  // Through Explorer: started from inside another app's sandbox, it fails on its own files.
  spawn('explorer.exe', [DOCKER_DESKTOP], { detached: true, stdio: 'ignore' })
    .on('error', () => {}) // the wait below reports it
    .unref();
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    if (succeeds('docker', 'ps')) return;
  }
  throw new Error('Docker Desktop did not start; start it yourself and try again');
}

/** Signs Docker in to ghcr.io with the GitHub command line's own sign-in. */
function signIn(image: string): void {
  if (!image.startsWith('ghcr.io/')) return; // other registries: `docker login` beforehand
  if (!read('gh', 'auth', 'status').includes('write:packages')) {
    throw new Error(
      'GitHub has not allowed this computer to publish images yet. Allow it once, then try again:\n' +
        '  gh auth refresh -h github.com -s write:packages',
    );
  }
  const user = read('gh', 'api', 'user', '--jq', '.login');
  execFileSync('docker', ['login', 'ghcr.io', '-u', user, '--password-stdin'], {
    input: read('gh', 'auth', 'token'),
    stdio: ['pipe', 'ignore', 'inherit'],
  });
}

/** A tag that sorts by time and says what was built: 20261211-143205-b8ec6ec, plus -dirty. */
function newBuild(): string {
  const time = new Date().toISOString().replace(/\D/g, '');
  const commit = read('git', 'rev-parse', '--short=7', 'HEAD');
  const dirty = read('git', 'status', '--porcelain') ? '-dirty' : '';
  return `${time.slice(0, 8)}-${time.slice(8, 14)}-${commit}${dirty}`;
}

async function health(url: string): Promise<{ ok?: boolean; build?: string | null } | undefined> {
  try {
    const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(5000) });
    return res.ok ? ((await res.json()) as { ok?: boolean; build?: string | null }) : undefined;
  } catch {
    return undefined;
  }
}

/** A key nothing is signed with, for the trial run. */
function throwawayKey(): string {
  return formatPublicKey(generateKeyPairSync('ed25519').publicKey);
}

/** Exits 0 if the controller in this container is healthy and serves the login page. */
const PROBE = `const u = 'http://127.0.0.1:8470';
Promise.all([fetch(u + '/healthz'), fetch(u + '/login')])
  .then(([h, l]) => (h.ok && l.ok ? h.json() : {}))
  .then((j) => process.exit(j.ok ? 0 : 1), () => process.exit(1));`;

/** Starts the image with an empty database, and fails if it doesn't come up. */
async function tryOut(image: string): Promise<void> {
  const name = `panelkeeper-try-${process.pid}`;
  const container = spawn('docker', [
    ...['run', '--rm', '--name', name],
    ...['-e', 'PK_PUBLIC_URL=http://127.0.0.1:8470', '-e', 'PK_ALLOW_INSECURE_HTTP=true'],
    ...['-e', `PK_ARTIFACT_PUBLIC_KEY=${throwawayKey()}`],
    // A hash that no password matches.
    ...['-e', `PK_ADMIN_PASSWORD_HASH=scrypt:32768:8:3:${'A'.repeat(22)}:${'A'.repeat(43)}`],
    image,
  ]);
  let output = '';
  let ended = false;
  for (const stream of [container.stdout, container.stderr]) {
    stream.on('data', (data: Buffer) => (output += data.toString()));
  }
  container.on('error', (err) => {
    output += err.message;
    ended = true;
  });
  container.on('exit', () => (ended = true));
  try {
    for (let i = 0; i < 30 && !ended; i++) {
      await sleep(1000);
      // Asked from inside the container, so it also works when Docker runs on another machine.
      if (
        spawnSync('docker', ['exec', name, 'node', '-e', PROBE], { stdio: 'ignore' }).status === 0
      )
        return;
    }
    console.error(output.split('\n').slice(-30).join('\n'));
    throw new Error('the new image does not start, so it was not published');
  } finally {
    if (!ended) spawnSync('docker', ['stop', name], { stdio: 'ignore' });
  }
}

/**
 * Makes a published build `latest`, in the registry only. Never through a local `latest`: when Docker
 * is the controller's own, its host's scheduled pull can put that back to the old image at any moment.
 */
function makeLatest(repository: string, build: string): void {
  const [latest, image] = [`${repository}:latest`, `${repository}:${build}`];
  run('docker', 'buildx', 'imagetools', 'create', '-t', latest, image);
}

async function waitForController(controller: string, build: string): Promise<void> {
  console.log(`Published. Waiting for ${controller} to run it…`);
  for (let i = 0; i < 120; i++) {
    if ((await health(controller))?.build === build) return;
    await sleep(5000);
  }
  throw new Error(
    'published, but the controller is not running it after 10 minutes. Check that its host pulls ' +
      "new images (deploy/README.md, Your own builds), and the container's log.",
  );
}

const start = Date.now();
try {
  const IMAGE = localSetting('PK_DEPLOY_IMAGE', '--image', values.image);
  const controller = localSetting('PK_CONTROLLER_URL', '--controller', values.controller).replace(
    /\/+$/,
    '',
  );
  const dryRun = values['dry-run'];
  if (!dryRun) signIn(IMAGE);
  await startDocker();
  const before = (await health(controller))?.build;
  const build = values.rollback ?? newBuild();
  const image = `${IMAGE}:${build}`;

  if (values.rollback) {
    run('docker', 'buildx', 'imagetools', 'inspect', image); // it has to exist
    if (!dryRun) makeLatest(IMAGE, build);
  } else {
    console.log(`Building ${build} (${read('git', 'branch', '--show-current') || 'no branch'})…`);
    run(
      'docker',
      ...['buildx', 'build', '--load', '--platform', values.platform, '--provenance=false'],
      ...['--build-arg', `PK_BUILD=${build}`, '-t', image, '.'],
    );
    console.log('Trying it out…');
    await tryOut(image);
    if (!dryRun) {
      run('docker', 'push', image);
      makeLatest(IMAGE, build);
    }
  }

  if (dryRun) {
    console.log('It works. Nothing was published.');
  } else {
    await waitForController(controller, build);
    console.log(`Done in ${Math.round((Date.now() - start) / 1000)} s: ${build}`);
    if (before && before !== build) {
      console.log(`To go back: corepack pnpm deploy:controller --rollback ${before}`);
    }
  }
} catch (err) {
  console.error(`deploy: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
