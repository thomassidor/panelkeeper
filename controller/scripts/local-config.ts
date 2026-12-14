// What the controller's scripts share, above all the settings for the scripts that deploy to your
// own controller (deploy-controller.ts, update-tablets.ts), so the repository holds nobody's
// addresses. A setting comes from a flag, else the environment, else deploy/local.env: KEY=VALUE
// lines, gitignored. For example:
//
//   PK_CONTROLLER_URL=https://panelkeeper.example.com
//   PK_DEPLOY_IMAGE=ghcr.io/you/panelkeeper-controller
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');
const localEnvFile = join(repo, 'deploy/local.env');

/** A setting, or an error that says where to put it. */
export function localSetting(name: string, flag: string, value?: string): string {
  if (value) return value;
  if (process.env[name]) return process.env[name];
  const file = existsSync(localEnvFile) ? parseEnv(readFileSync(localEnvFile, 'utf8')) : {};
  const found = file[name];
  if (found) return found;
  throw new Error(`needs ${flag}, or ${name} in the environment or in ${localEnvFile}`);
}

/**
 * Where the update signing key is: `PK_SIGNING_KEY`, or `secrets/signing.key` in the repository.
 * The same as agent-linux/scripts/update-key.ts, which this project can't import.
 */
export function signingKeyFile(): string {
  return process.env.PK_SIGNING_KEY ?? join(repo, 'secrets/signing.key');
}

/** Asks on stderr and reads a line without showing it. Without a terminal it reads stdin. */
export async function askHidden(prompt: string): Promise<string> {
  process.stderr.write(prompt);
  const hidden = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({
    input: process.stdin,
    output: hidden,
    terminal: process.stdin.isTTY === true,
  });
  const answer = await rl.question('');
  rl.close();
  process.stderr.write('\n');
  return answer;
}
