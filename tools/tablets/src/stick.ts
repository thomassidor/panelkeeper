import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync, statfsSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isTimeZone } from '@panelkeeper/protocol';
import type { Asker } from './ask.ts';
import { Problem } from './problem.ts';

/** What the stick needs besides what the controller knows, as installer-linux/.env has it. */
export type TabletSettings = Record<string, string>;

/** `Kitchen (left)` as a host name: `panel-kitchen-left`. */
export function hostName(label: string): string {
  const plain = label
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  return `panel-${plain}`.slice(0, 40).replace(/-+$/, '');
}

/** Asks what the tablet needs. The rules are those of installer-linux/build.sh. */
export async function askSettings(
  asker: Pick<Asker, 'ask'>,
  timezone: string,
): Promise<TabletSettings> {
  const settings: TabletSettings = {};
  const ssid = await asker.ask({
    text: 'The tablet’s Wi-Fi name (just Enter for a network cable)',
    otherwise: '',
  });
  if (ssid) {
    settings.PK_WIFI_SSID = ssid;
    settings.PK_WIFI_PSK = await asker.ask({
      text: 'The Wi-Fi password (not shown)',
      hidden: true,
      wrong: (v) =>
        v.length < 8 || v.length > 63 ? 'A WPA2 password has 8 to 63 characters.' : null,
    });
    settings.PK_WIFI_COUNTRY = (
      await asker.ask({
        text: 'Your country’s two-letter code, for the Wi-Fi channels (such as DE or US)',
        wrong: (v) => (/^[a-z]{2}$/i.test(v) ? null : 'Two letters, please.'),
      })
    ).toUpperCase();
  }
  settings.PK_TIMEZONE = await asker.ask({
    text: 'Time zone',
    otherwise: timezone,
    wrong: (v) => (isTimeZone(v) ? null : 'Not a time zone; use a name like Europe/Berlin.'),
  });
  settings.PK_KEYBOARD = await asker.ask({
    text: 'Keyboard layout, for a keyboard you may plug in (us, gb, de, dk …)',
    otherwise: 'us',
    wrong: (v) => (/^[a-z]{2,8}$/.test(v) ? null : 'A layout such as us, gb, de or dk.'),
  });
  const key = await asker.ask({
    text: 'SSH public key, to log in to the tablet for repairs (just Enter for no SSH)',
    otherwise: '',
    wrong: (v) =>
      v === '' || /^(ssh-|ecdsa-|sk-)\S+\s+[A-Za-z0-9+/]+=*(\s.*)?$/.test(v)
        ? null
        : 'That isn’t a public key: it is the whole line of a file such as id_ed25519.pub.',
  });
  if (key) settings.PK_ADMIN_SSH_PUBKEY = key;
  settings.PK_SSH = key ? 'on' : 'off';
  settings.PK_ADMIN_USER = 'pkadmin';
  return settings;
}

/** The settings as build.sh reads them: quoted, so that ` #` in a password isn't a comment. */
export function envFile(settings: TabletSettings): string {
  return Object.entries(settings)
    .map(([key, value]) => {
      const quote = /"\s*#/.test(value) ? "'" : '"';
      return `${key}=${quote}${value}${quote}\n`;
    })
    .join('');
}

const sha256 = async (file: string) => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
};

/** Room for the ISO, the installer made from it and the agent. */
const NEEDS_BYTES = 8e9;

/**
 * The Ubuntu Server ISO that this release was tested with, downloaded into `work` once.
 * `pin` is a line of sha256sum (installer-linux/ubuntu-iso.sha256).
 */
export async function ubuntuIso(
  work: string,
  pin: string,
  site = 'https://releases.ubuntu.com/24.04',
): Promise<string> {
  const [, wanted, name] = /^([0-9a-f]{64}) [* ](\S+)$/.exec(pin.trim())!;
  const file = join(work, name!);
  if (existsSync(file)) {
    console.log(`Checking ${name}…`);
    if ((await sha256(file)) === wanted) return file;
    throw new Problem(`${name} is damaged: delete it, and get a new command to try again.`);
  }
  const { bavail, bsize } = statfsSync(work);
  if (bavail * bsize < NEEDS_BYTES)
    throw new Problem(
      `This folder’s disk has ${(bavail * bsize) / 1e9 < 1 ? 'less than 1' : Math.floor((bavail * bsize) / 1e9)} GB free; the installer needs ${NEEDS_BYTES / 1e9}.`,
    );
  console.log(`Downloading ${name}…`);
  const res = await fetch(`${site}/${name}`).catch((err: Error) => {
    throw new Problem(`Can’t download Ubuntu (${err.message}). Is this computer online?`);
  });
  if (!res.ok || !res.body) throw new Problem(`Can’t download Ubuntu: HTTP ${res.status}.`);
  const total = Number(res.headers.get('content-length')) || 0;
  const hash = createHash('sha256');
  let got = 0;
  let shown = -1;
  const watch = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      got += chunk.length;
      const tenth = total ? Math.floor((got / total) * 10) : 0;
      if (tenth > shown) console.log(`  ${(shown = tenth) * 10} %`);
      done(null, chunk);
    },
  });
  const partial = `${file}.partial`;
  try {
    await pipeline(Readable.fromWeb(res.body), watch, createWriteStream(partial));
    if (hash.digest('hex') !== wanted)
      throw new Problem('The download is damaged. Get a new command and try again.');
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
  }
  return file;
}

/** Builds `panelkeeper-installer.iso` in `work` with installer-linux/build.sh. */
export async function buildStick(opts: {
  installer: string;
  work: string;
  temp: string;
  iso: string;
  settings: TabletSettings;
}): Promise<string> {
  const env = join(opts.temp, 'tablet.env');
  await writeFile(env, envFile(opts.settings), { mode: 0o600 });
  const insecure = opts.settings.PK_CONTROLLER_URL?.startsWith('http://') ? ['--insecure'] : [];
  try {
    execFileSync(
      'bash',
      [join(opts.installer, 'build.sh'), '--iso', opts.iso, '--env', env]
        .concat(['--out', opts.work])
        .concat(insecure),
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
  } catch {
    throw new Problem('The installer couldn’t be built; the reason is above.');
  }
  return join(opts.work, 'panelkeeper-installer.iso');
}

export const isoPin = (installer: string) =>
  readFileSync(join(installer, 'ubuntu-iso.sha256'), 'utf8');
