// Settings for the scripts that deploy to your own controller (deploy-controller.ts,
// update-tablets.ts), so the repository holds nobody's addresses. A setting comes from a flag,
// else the environment, else deploy/local.env: KEY=VALUE lines, gitignored. For example:
//
//   PK_CONTROLLER_URL=https://panelkeeper.example.com
//   PK_DEPLOY_IMAGE=ghcr.io/you/panelkeeper-controller
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');
export const localEnvFile = join(repo, 'deploy/local.env');

/** A setting, or an error that says where to put it. */
export function localSetting(name: string, flag: string, value?: string): string {
  if (value) return value;
  if (process.env[name]) return process.env[name];
  const file = existsSync(localEnvFile) ? parseEnv(readFileSync(localEnvFile, 'utf8')) : {};
  const found = file[name];
  if (found) return found;
  throw new Error(`needs ${flag}, or ${name} in the environment or in ${localEnvFile}`);
}
