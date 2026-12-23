import { execFileSync } from 'node:child_process';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Platform } from '@panelkeeper/protocol';
import { packAgent } from '../../../agent-linux/scripts/pack.ts';
import { writeUpdateFile } from '../../../agent-linux/scripts/sign.ts';
import type { Keys } from './keys.ts';

/**
 * The tablets' software as the image has it, signed by nobody: `linux/`, the bundled agent
 * (agent-linux/dist/stage), and `android/`, the app with Gradle's output-metadata.json.
 */
export type Software = string;

/** The Linux agent's tarball, trusting updates signed with `publicKey`; its version. */
export function linuxAgent(software: Software, publicKey: KeyObject, tarball: string): string {
  const stage = join(software, 'linux');
  packAgent(stage, publicKey, tarball);
  return readFileSync(join(stage, 'VERSION'), 'utf8').trim();
}

/** Signs the Android app with your key; its version. */
function androidApp(software: Software, key: ReturnType<Keys['android']>, apk: string): string {
  const dir = join(software, 'android');
  const { elements } = JSON.parse(readFileSync(join(dir, 'output-metadata.json'), 'utf8')) as {
    elements: { versionName: string; outputFile: string }[];
  };
  const { versionName, outputFile } = elements[0]!;
  execFileSync(
    'apksigner',
    ['sign', '--ks', key.keystore, '--ks-key-alias', key.alias, '--ks-pass', 'env:PK_STORE_PASS']
      // As Gradle signs it (pnpm release:android): v2 and v3, for Android 11 and newer.
      .concat(['--v2-signing-enabled', 'true', '--v3-signing-enabled', 'true'])
      .concat(['--v1-signing-enabled', 'false'])
      .concat(['--out', apk, join(dir, outputFile)]),
    { stdio: 'inherit', env: { ...process.env, PK_STORE_PASS: key.password } },
  );
  return versionName;
}

/** The signed `.pkupdate` file for a platform. `temp` is a folder to work in. */
export function signedSoftware(
  platform: Platform,
  opts: {
    software: Software;
    signing: ReturnType<Keys['signing']>;
    android: () => ReturnType<Keys['android']>;
    temp: string;
  },
): { version: string; file: Buffer } {
  const artifact = join(opts.temp, platform);
  const out = `${artifact}.pkupdate`;
  const version =
    platform === 'linux'
      ? linuxAgent(opts.software, opts.signing.publicKey, artifact)
      : androidApp(opts.software, opts.android(), artifact);
  writeUpdateFile({ artifact, platform, version, keyFile: opts.signing.file, out });
  return { version, file: readFileSync(out) };
}
