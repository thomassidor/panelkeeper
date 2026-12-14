// pnpm release:android [--out <file>]
//
// Builds the Android app, signed with agent-android/secrets/release.jks (pnpm android-key), and
// signs it as an update with secrets/signing.key (pnpm signing-key), as
// agent-android/dist/panelkeeper-android-<version>.pkupdate (or --out). Upload that file on the
// Updates page, or let pnpm update:tablets do it all.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { writeUpdateFile } from '../../agent-linux/scripts/sign.ts';
import { signingKeyFile } from '../../agent-linux/scripts/update-key.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { out: { type: 'string' } } });
const fail = (msg: string): never => {
  console.error(`release: ${msg}`);
  process.exit(1);
};

const keyFile = signingKeyFile();
if (!existsSync(keyFile)) fail(`no signing key at ${keyFile}; make one with: pnpm signing-key`);
if (!existsSync(join(root, 'keystore.properties')))
  fail('no app signing key; make one with: pnpm android-key');

const windows = process.platform === 'win32';
// By full path: cmd.exe doesn't always look in the current folder.
execFileSync(
  join(root, windows ? 'gradlew.bat' : 'gradlew'),
  [':app:assembleRelease', '--console=plain'],
  {
    cwd: root,
    stdio: 'inherit',
    shell: windows, // Node doesn't run .bat files directly
  },
);

const apkDir = join(root, 'app/build/outputs/apk/release');
const built = JSON.parse(readFileSync(join(apkDir, 'output-metadata.json'), 'utf8')) as {
  elements: { versionCode: number; versionName: string; outputFile: string }[];
};
const { versionCode, versionName: version, outputFile } = built.elements[0]!;
if (versionCode <= 1) fail('no git history here, so no version code; release from a git clone');
if (version.endsWith('-dirty')) fail('there are uncommitted changes; commit them first');

const out = values.out
  ? resolve(values.out)
  : join(root, 'dist', `panelkeeper-android-${version}.pkupdate`);
mkdirSync(dirname(out), { recursive: true });
writeUpdateFile({ artifact: join(apkDir, outputFile), platform: 'android', version, keyFile, out });
console.log(`signed ${out}`);
