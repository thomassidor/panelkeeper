// pnpm update:tablets [--device <name>]... [--controller <url>]
//
// Builds the Linux agent as it is in this checkout, signs it, uploads it to the controller and
// installs it on every Linux tablet that is online (or only on the named ones). The controller can
// also be PK_CONTROLLER_URL in the environment or in deploy/local.env (gitignored).
//
// The first time it asks for an API token (admin page → Settings → API tokens) and keeps it in
// secrets/controller-token, next to the signing key.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { localSetting, repo } from './local-config.ts';
import { pushUpdate } from './push-update.ts';

const keyFile = process.env.PK_SIGNING_KEY ?? join(repo, 'secrets/signing.key');
const tokenFile = join(dirname(keyFile), 'controller-token');
const file = join(repo, 'agent-linux/dist/update.pkupdate');

const { values } = parseArgs({
  options: {
    device: { type: 'string', multiple: true },
    controller: { type: 'string' },
  },
});

async function askToken(): Promise<string> {
  if (!process.stdin.isTTY) throw new Error(`no API token in ${tokenFile}; run this in a terminal`);
  console.log('Make an API token on the admin page (Settings → API tokens) and paste it here.');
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

const start = Date.now();
try {
  const controller = localSetting('PK_CONTROLLER_URL', '--controller', values.controller);
  const token = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : await askToken();
  execFileSync(
    process.execPath,
    [
      '--conditions=panelkeeper-source',
      join(repo, 'agent-linux/scripts/release.ts'),
      '--allow-dirty',
      '--out',
      file,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const ok = await pushUpdate({
    controller: controller.replace(/\/+$/, ''),
    token,
    file: readFileSync(file),
    devices: values.device,
    log: console.log,
  });
  const took = `${Math.round((Date.now() - start) / 1000)} s`;
  console.log(ok ? `Updated in ${took}.` : `Not updated everywhere (${took}).`);
  process.exitCode = ok ? 0 : 1;
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('API token')) rmSync(tokenFile, { force: true }); // ask again next time
  console.error(`update: ${message}`);
  process.exitCode = 1;
}
