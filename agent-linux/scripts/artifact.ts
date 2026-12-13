import { execFileSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';

/** A file inside an agent tarball, or undefined if it has none (`name` or `./name`). */
export function fileInTarball(artifact: string, name: string): string | undefined {
  for (const entry of [name, `./${name}`]) {
    try {
      // Relative path and cwd: GNU tar reads `E:` as a remote host.
      return execFileSync('tar', ['-xzOf', basename(artifact), entry], {
        cwd: dirname(resolve(artifact)),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      // not under this name
    }
  }
  return undefined;
}

/**
 * The version to sign an existing tarball as: its own `VERSION`, which the tablet's updater
 * insists on ("the update is X, not Y"). `requested` (`--version`) must match it.
 */
export function artifactVersion(artifact: string, requested?: string): string {
  const inside = fileInTarball(artifact, 'VERSION')?.trim();
  if (!inside) throw new Error(`${artifact} has no VERSION`);
  if (requested !== undefined && requested !== inside) {
    throw new Error(`${artifact} is version ${inside}, not ${requested}`);
  }
  return inside;
}
