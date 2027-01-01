// pnpm deploy:website [--dry-run]
//
// Builds the website for its real address and hands the folder to your own deploy command. Both
// are yours, so they live outside the repository: in the environment or in deploy/local.env
// (gitignored; PK_LOCAL_ENV names another file), for example
//
//   PK_WEBSITE_URL=https://panelkeeper.example.com/
//   PK_WEBSITE_DEPLOY=rsync -a --delete {dir}/ www@example.com:/srv/panelkeeper/
//
// {dir} in the command becomes the built folder. --dry-run builds it and prints the command.
// PK_WEBSITE_AUTHOR_NAME and PK_WEBSITE_AUTHOR_URL, if set, put who made the site in a bar at the top,
// in the footer and in the page's structured data. PK_WEBSITE_HEAD, if set, is HTML for the end of the
// page's head, such as your host's visitor statistics.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { type Author, buildSite, repoRoot } from './build.ts';

const localEnv = process.env.PK_LOCAL_ENV || join(repoRoot, 'deploy/local.env');

const file = existsSync(localEnv) ? parseEnv(readFileSync(localEnv, 'utf8')) : {};
const optional = (name: string): string | undefined => process.env[name] ?? file[name];

function setting(name: string): string {
  const value = optional(name);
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

const authorName = optional('PK_WEBSITE_AUTHOR_NAME');
const authorUrl = optional('PK_WEBSITE_AUTHOR_URL');
const author: Author | undefined =
  authorName && authorUrl ? { name: authorName, url: new URL(authorUrl).href } : undefined;

await buildSite(join(repoRoot, 'website/_site'), url.href, author, optional('PK_WEBSITE_HEAD'));
console.log(`Built the website for ${url.href}`);
if (values['dry-run']) {
  console.log(`Would run: ${command}`);
} else {
  const { status, error } = spawnSync(command, { shell: true, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
  console.log(`The website is at ${url.href}`);
}
