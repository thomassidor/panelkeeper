// pnpm deploy:website [--dry-run]
//
// Builds the website for its real address and hands the folder to your own deploy command. Both
// are yours, so they live outside the repository: in the environment or in deploy/local.env
// (gitignored), for example
//
//   PK_WEBSITE_URL=https://panelkeeper.example.com/
//   PK_WEBSITE_DEPLOY=rsync -a --delete {dir}/ www@example.com:/srv/panelkeeper/
//
// {dir} in the command becomes the built folder. --dry-run builds it and prints the command.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { buildSite, repoRoot } from './build.ts';

const localEnv = join(repoRoot, 'deploy/local.env');

function setting(name: string): string {
  const file = existsSync(localEnv) ? parseEnv(readFileSync(localEnv, 'utf8')) : {};
  const value = process.env[name] ?? file[name];
  if (!value) throw new Error(`needs ${name} in the environment or in ${localEnv}`);
  return value;
}

/** The deploy command with the folder put in, quoted for the shell it runs in. */
function deployCommand(template: string, dir: string): string {
  if (!template.includes('{dir}'))
    throw new Error('PK_WEBSITE_DEPLOY needs {dir} where the folder goes');
  return template.replaceAll('{dir}', `"${dir}"`);
}

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false } } });
const url = new URL(setting('PK_WEBSITE_URL'));
const command = deployCommand(setting('PK_WEBSITE_DEPLOY'), join(repoRoot, 'website/_site'));

await buildSite(join(repoRoot, 'website/_site'), url.href);
console.log(`Built the website for ${url.href}`);
if (values['dry-run']) {
  console.log(`Would run: ${command}`);
} else {
  const { status, error } = spawnSync(command, { shell: true, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
  console.log(`The website is at ${url.href}`);
}
