import {
  chownSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { formatPublicKey } from '@panelkeeper/protocol';
import { Asker } from './ask.ts';
import { Controller } from './controller.ts';
import { KEYS, Keys } from './keys.ts';
import { linuxAgent, signedSoftware } from './software.ts';
import { askSettings, buildStick, hostName, isoPin, ubuntuIso } from './stick.ts';

const PLATFORM = { android: 'Android app', linux: 'Linux software' };

/**
 * In the container everything is root's: give what was made to the owner of the folder, or its
 * owner couldn't back the keys up.
 */
function handOver(work: string): void {
  const { uid, gid } = statSync(work);
  if (process.getuid?.() !== 0 || uid === 0) return;
  const give = (path: string) => {
    if (!existsSync(path) || lstatSync(path).isSymbolicLink()) return;
    chownSync(path, uid, gid);
    if (statSync(path).isDirectory()) for (const f of readdirSync(path)) give(join(path, f));
  };
  give(join(work, KEYS));
  for (const f of readdirSync(work))
    if (/^(ubuntu-|panelkeeper-).*\.iso$/.test(f)) give(join(work, f));
}

/** Does what the code from the admin page is for (docs/03-controller.md Decision 41). */
export async function run(opts: {
  url: string;
  code: string;
  /** The folder the command runs in. */
  work: string;
  /** The tablets' software (software.ts), and the installer-linux folder. */
  software: string;
  installer: string;
}): Promise<void> {
  const { work, software, installer } = opts;
  const controller = new Controller(opts.url, opts.code);
  const job = await controller.job();
  const keys = new Keys(work);
  const temp = mkdtempSync(join(tmpdir(), 'pk-tablets-'));
  try {
    const signing = keys.signing(job.updateKey);
    await controller.trust(formatPublicKey(signing.publicKey));
    if (job.job === 'software') {
      const android = () => keys.android(job.androidCertificate);
      for (const platform of job.platforms) {
        console.log(`Signing the ${PLATFORM[platform]}…`);
        const { version, file } = signedSoftware(platform, { software, signing, android, temp });
        const isNew = await controller.upload(file);
        console.log(
          `${PLATFORM[platform]} ${version}: ${isNew ? 'uploaded' : 'was there already'}.`,
        );
      }
      await controller.done();
      console.log('\nDone. Go on in the admin page.');
    } else {
      console.log(`A USB stick for “${job.label}”.\n`);
      const asker = new Asker();
      const settings = await askSettings(asker, job.timezone);
      asker.close();
      const iso = await ubuntuIso(work, isoPin(installer));
      const tarball = join(temp, 'agent.tar.gz');
      linuxAgent(software, signing.publicKey, tarball);
      // Only now, so that the code's time starts when the stick is ready.
      const { linux } = await controller.setupCode();
      console.log('Building the installer…');
      const made = await buildStick({
        installer,
        work,
        temp,
        iso,
        settings: {
          ...linux,
          ...settings,
          PK_HOSTNAME: hostName(job.label),
          PK_AGENT_TARBALL: tarball,
        },
      });
      console.log(
        `\nDone: ${basename(made)}. Write it to a USB stick, and delete it once the tablet is set up: it holds the tablet’s setup code${settings.PK_WIFI_SSID ? ' and the Wi-Fi key' : ''}.`,
      );
    }
    if (keys.made.length)
      console.log(
        `\nBACK UP the folder ${KEYS} now, somewhere private: it has your new keys.\nWithout them you can’t update your tablets.`,
      );
  } finally {
    rmSync(temp, { recursive: true, force: true });
    handOver(work);
  }
}
