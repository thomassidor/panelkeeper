import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Credentials } from '@panelkeeper/agent-core';
import type { DeviceConfig } from '@panelkeeper/protocol';
import type { Paths } from './paths.ts';

/** Written by the installer: how to enroll. Deleted after a successful enrollment. */
export interface Bootstrap {
  controllerUrl: string;
  enrollmentToken: string;
  name: string;
}

export async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Atomic write (temp file + rename), optionally private. */
async function writeJson(path: string, value: unknown, mode = 0o644): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  await chmod(tmp, mode);
  await rename(tmp, path);
}

export class Persist {
  private readonly paths: Paths;

  constructor(paths: Paths) {
    this.paths = paths;
  }

  bootstrap = () => readJson<Bootstrap>(join(this.paths.etc, 'bootstrap.json'));
  removeBootstrap = () => rm(join(this.paths.etc, 'bootstrap.json'), { force: true });

  /** Credentials plus the controller URL they belong to. */
  device = () =>
    readJson<{ controllerUrl: string; name: string; credentials: Credentials }>(
      join(this.paths.etc, 'device.json'),
    );
  saveDevice = (controllerUrl: string, name: string, credentials: Credentials) =>
    writeJson(join(this.paths.etc, 'device.json'), { controllerUrl, name, credentials }, 0o600);

  config = () =>
    readJson<{ version: number; config: DeviceConfig }>(join(this.paths.state, 'config.json'));
  saveConfig = (version: number, config: DeviceConfig) =>
    writeJson(join(this.paths.state, 'config.json'), { version, config });
}
