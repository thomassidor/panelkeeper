// pnpm update:tablets [--linux] [--android] [--device <name>]... [--controller <url>]
//
// Builds the agents as they are in this checkout, signs them, uploads them to the controller and
// installs them on every tablet that is online: the Linux agent on the Linux tablets and the
// Android app on the Android ones. --linux or --android keeps to one platform; --device names the
// tablets instead (online or not), and only their platforms are built. The Linux agent may be
// built of uncommitted changes; the Android app may not (release:android refuses). The controller
// can also be PK_CONTROLLER_URL in the environment or in deploy/local.env (gitignored).
//
// The first time it asks for an API token (admin page → Settings → Homey and other apps) and keeps
// it in secrets/controller-token, next to the signing key.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { localSetting, repo } from './local-config.ts';
import { choosePlatforms, listDevices, pushUpdate, type Platform } from './push-update.ts';

const keyFile = process.env.PK_SIGNING_KEY ?? join(repo, 'secrets/signing.key');
const tokenFile = join(dirname(keyFile), 'controller-token');

/** How each platform's update is built, and where the file goes. */
const BUILDS: Record<Platform, { name: string; script: string; args: string[]; file: string }> = {
  linux: {
    name: 'Linux',
    script: 'agent-linux/scripts/release.ts',
    args: ['--allow-dirty'],
    file: join(repo, 'agent-linux/dist/update.pkupdate'),
  },
  android: {
    name: 'Android',
    script: 'agent-android/scripts/release.ts',
    args: [],
    file: join(repo, 'agent-android/dist/update.pkupdate'),
  },
};

const { values } = parseArgs({
  options: {
    linux: { type: 'boolean', default: false },
    android: { type: 'boolean', default: false },
    device: { type: 'string', multiple: true },
    controller: { type: 'string' },
  },
});

async function askToken(): Promise<string> {
  if (!process.stdin.isTTY) throw new Error(`no API token in ${tokenFile}; run this in a terminal`);
  console.log(
    'Make an API token on the admin page (Settings → Homey and other apps) and paste it here.',
  );
  process.stdout.write('Token (not shown): ');
  const hidden = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input: process.stdin, output: hidden, terminal: true });
  const token = (await rl.question('')).trim();
  rl.close();
  console.log();
  if (!token) throw new Error('no token given');
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  return token;
}

/** Builds and signs one platform's update; the build's own errors are already on the screen. */
function build(platform: Platform): Buffer {
  const { script, args, file } = BUILDS[platform];
  try {
    execFileSync(
      process.execPath,
      ['--conditions=panelkeeper-source', join(repo, script), ...args, '--out', file],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
  } catch {
    throw new Error('the build failed (see above)');
  }
  return readFileSync(file);
}

const start = Date.now();
try {
  const controller = localSetting('PK_CONTROLLER_URL', '--controller', values.controller).replace(
    /\/+$/,
    '',
  );
  const token = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : await askToken();
  const only = (['linux', 'android'] as const).filter((p) => values[p]);
  const plan = choosePlatforms(await listDevices(controller, token), {
    names: values.device,
    only: only.length ? [...only] : undefined,
  });

  // One platform failing doesn't stop the next.
  let ok = true;
  for (const { platform, names } of plan) {
    const { name } = BUILDS[platform];
    console.log(`${name}: building`);
    try {
      ok =
        (await pushUpdate({
          controller,
          token,
          file: build(platform),
          devices: names,
          log: console.log,
        })) && ok;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('API token')) throw err;
      console.error(`${name}: ${message}`);
      ok = false;
    }
  }
  const took = `${Math.round((Date.now() - start) / 1000)} s`;
  console.log(ok ? `Updated in ${took}.` : `Not updated everywhere (${took}).`);
  process.exitCode = ok ? 0 : 1;
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('API token')) rmSync(tokenFile, { force: true }); // ask again next time
  console.error(`update: ${message}`);
  process.exitCode = 1;
}
