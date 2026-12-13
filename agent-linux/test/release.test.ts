import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { artifactVersion, fileInTarball } from '../scripts/artifact.ts';

let dir: string;

/** A tarball of `files`, as bundle.ts packs it (or with `./` names, as `tar -C dir .` does). */
function tarball(files: Record<string, string>, dotSlash = false): string {
  const src = join(dir, 'src');
  rmSync(src, { recursive: true, force: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(src, name, '..'), { recursive: true });
    writeFileSync(join(src, name), text);
  }
  const names = dotSlash ? ['.'] : Object.keys(files).map((n) => n.split('/')[0]!);
  execFileSync('tar', ['-czf', '../agent.tar.gz', ...new Set(names)], { cwd: src });
  return join(dir, 'agent.tar.gz');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pk-release-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('signing an existing tarball', () => {
  it('takes the version from its VERSION file', () => {
    const artifact = tarball({ VERSION: '0.2.0-abc1234\n', 'agent.mjs': '' });
    expect(artifactVersion(artifact)).toBe('0.2.0-abc1234');
    expect(artifactVersion(artifact, '0.2.0-abc1234')).toBe('0.2.0-abc1234');
  });

  it('refuses a --version the tarball is not, as the tablet would', () => {
    const artifact = tarball({ VERSION: '0.2.0-abc1234\n' });
    expect(() => artifactVersion(artifact, '0.2.0-def5678')).toThrow(
      'is version 0.2.0-abc1234, not 0.2.0-def5678',
    );
  });

  it('refuses a tarball without a VERSION', () => {
    expect(() => artifactVersion(tarball({ 'agent.mjs': '' }))).toThrow('has no VERSION');
  });

  it('reads files stored with ./ names too', () => {
    const artifact = tarball({ VERSION: '9.9\n', 'rootfs/opt/key.pem': 'KEY' }, true);
    expect(artifactVersion(artifact)).toBe('9.9');
    expect(fileInTarball(artifact, 'rootfs/opt/key.pem')).toBe('KEY');
    expect(fileInTarball(artifact, 'missing')).toBeUndefined();
  });
});
