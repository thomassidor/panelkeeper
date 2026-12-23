import { execFileSync } from 'node:child_process';
import type { KeyObject } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pemOf } from './update-key.ts';

/** Where the key a tablet checks updates against is, in the stage folder and in the tarball. */
export const UPDATE_KEY = 'rootfs/opt/panelkeeper/update-key.pem';

/**
 * Packs a bundled agent (bundle.ts) as the tarball a tablet gets, trusting updates signed with
 * `updateKey`. The key is never in the repository or a published image: every installation signs
 * its updates with its own.
 */
export function packAgent(stage: string, updateKey: KeyObject, tarball: string): void {
  writeFileSync(join(stage, UPDATE_KEY), pemOf(updateKey));
  // On Windows this is bsdtar, which can't store the executable bit; the installer and the
  // updater set the modes. By standard output and cwd: GNU tar reads `E:` as a remote host.
  const parts = ['agent.mjs', 'node', 'VERSION', 'rootfs', 'node_modules', 'model'];
  const packed = execFileSync('tar', ['-czf', '-', ...parts], {
    cwd: stage,
    maxBuffer: 512 * 1024 * 1024,
  });
  writeFileSync(tarball, packed);
}
