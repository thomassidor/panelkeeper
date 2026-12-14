// Where the deploy scripts find your own settings: a flag, the environment, else a KEY=VALUE file,
// deploy/local.env unless PK_LOCAL_ENV names another (a private repo of your own, for example).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localEnvFile, localSetting, repo } from '../scripts/local-config.ts';

describe('localSetting', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pk-local-env-'));
    vi.stubEnv('PK_TEST_SETTING', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads deploy/local.env in the repository by default', () => {
    vi.stubEnv('PK_LOCAL_ENV', '');
    expect(localEnvFile()).toBe(join(repo, 'deploy/local.env'));
  });

  it('reads the file PK_LOCAL_ENV names', () => {
    const file = join(dir, 'home.env');
    writeFileSync(file, 'PK_TEST_SETTING=https://panelkeeper.example.com\n');
    vi.stubEnv('PK_LOCAL_ENV', file);
    expect(localEnvFile()).toBe(file);
    expect(localSetting('PK_TEST_SETTING', '--test')).toBe('https://panelkeeper.example.com');
  });

  it('prefers the flag, then the environment, to the file', () => {
    const file = join(dir, 'home.env');
    writeFileSync(file, 'PK_TEST_SETTING=from-file\n');
    vi.stubEnv('PK_LOCAL_ENV', file);
    vi.stubEnv('PK_TEST_SETTING', 'from-env');
    expect(localSetting('PK_TEST_SETTING', '--test')).toBe('from-env');
    expect(localSetting('PK_TEST_SETTING', '--test', 'from-flag')).toBe('from-flag');
  });

  it('names the file it read when the setting is missing', () => {
    const file = join(dir, 'missing.env');
    vi.stubEnv('PK_LOCAL_ENV', file);
    expect(() => localSetting('PK_TEST_SETTING', '--test')).toThrow(file);
  });
});
