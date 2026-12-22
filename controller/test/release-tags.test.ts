// Which tags release.yml gives a new controller image, without publishing anything.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repo } from '../scripts/local-config.ts';

const script = join(repo, '.github/scripts/release-tags.sh');

function run(version: string, published: string[]) {
  const input = published.map((tag) => `${tag}\n`).join('');
  return spawnSync('bash', [script, version], { input, encoding: 'utf8' });
}

function tags(version: string, published: string[]): string[] {
  const { status, stdout, stderr } = run(version, published);
  expect(stderr).toBe('');
  expect(status).toBe(0);
  return stdout.trim().split('\n');
}

// The script runs on GitHub's Ubuntu; Windows may have no bash.
describe.skipIf(process.platform === 'win32')('the tags of a release', () => {
  it('moves everything for the highest version', () => {
    expect(tags('0.4.4', ['v0.4.3', 'v0.4.2', 'v0.3.0'])).toEqual(['0.4.4', '0.4', 'latest']);
    expect(tags('0.5.0', ['v0.4.3', 'v0.3.0'])).toEqual(['0.5.0', '0.5', 'latest']);
  });

  it('moves everything for the first release', () => {
    expect(tags('0.1.0', [])).toEqual(['0.1.0', '0.1', 'latest']);
  });

  it('leaves latest alone for a patch of an older minor version', () => {
    expect(tags('0.3.1', ['v0.4.3', 'v0.3.0'])).toEqual(['0.3.1', '0.3']);
  });

  it('leaves the minor version alone too when a higher patch is out', () => {
    expect(tags('0.4.1', ['v0.4.3', 'v0.4.2'])).toEqual(['0.4.1']);
  });

  it('gives the same tags when a release is run again', () => {
    expect(tags('0.4.3', ['v0.4.3', 'v0.4.2'])).toEqual(['0.4.3', '0.4', 'latest']);
  });

  it('compares numbers, not text', () => {
    expect(tags('0.10.0', ['v0.9.0'])).toEqual(['0.10.0', '0.10', 'latest']);
    expect(tags('0.9.1', ['v0.10.0', 'v0.9.0'])).toEqual(['0.9.1', '0.9']);
    expect(tags('0.4.10', ['v0.4.9'])).toEqual(['0.4.10', '0.4', 'latest']);
    expect(tags('0.4.9', ['v0.4.10'])).toEqual(['0.4.9']);
    expect(tags('1.0.0', ['v0.99.99'])).toEqual(['1.0.0', '1.0', 'latest']);
  });

  it('does not take 0.40 for 0.4', () => {
    expect(tags('0.4.4', ['v0.40.5', 'v0.4.3'])).toEqual(['0.4.4', '0.4']);
  });

  it('gives a pre-release only its own tag, and ignores published ones', () => {
    expect(tags('0.5.0-rc.1', ['v0.4.3'])).toEqual(['0.5.0-rc.1']);
    expect(tags('0.4.4', ['v0.5.0-rc.1', 'v0.4.3'])).toEqual(['0.4.4', '0.4', 'latest']);
  });

  it('ignores tags that are no version', () => {
    expect(tags('0.4.4', ['nightly', 'v9', 'v0.4.3'])).toEqual(['0.4.4', '0.4', 'latest']);
  });

  it('refuses what is not a version', () => {
    for (const version of ['', 'v0.4.4', '0.4', 'latest']) {
      const { status, stdout } = run(version, []);
      expect([version, status, stdout]).toEqual([version, 1, '']);
    }
  });

  it('decides latest nowhere else in the release workflow', () => {
    const workflow = readFileSync(join(repo, '.github/workflows/release.yml'), 'utf8');
    expect(workflow).toContain('.github/scripts/release-tags.sh "$VERSION"');
    expect(workflow).not.toContain(':latest"');
    expect(workflow).toMatch(/gh release create .*"--latest=\$LATEST"/);
  });
});

// Asked of git, as a disk that keeps no modes shows every file as executable.
it('has every script that a workflow runs by its path executable in git', () => {
  const dir = join(repo, '.github/workflows');
  const scripts = readdirSync(dir).flatMap((file) =>
    [
      ...readFileSync(join(dir, file), 'utf8').matchAll(/^\s*(?:(?:- )?run: )?([\w./-]+\.sh)\b/gm),
    ].map((match) => match[1]!),
  );
  expect(scripts).toContain('.github/scripts/release-tags.sh');
  const { stdout } = spawnSync('git', ['ls-files', '-s', '--', ...scripts], {
    cwd: repo,
    encoding: 'utf8',
  });
  const files = stdout.trim().split('\n');
  expect(files).toHaveLength(new Set(scripts).size);
  expect(files.filter((line) => !line.startsWith('100755'))).toEqual([]);
});
