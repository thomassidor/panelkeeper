import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const KIOSK_UNIT = 'panelkeeper-kiosk.service';

/** Reboots through logind; a polkit rule lets the `panelkeeper` user do this. */
export async function reboot(): Promise<void> {
  await run('systemctl', ['reboot'], { timeout: 10_000 });
}

/**
 * Settings that need the browser restarted: screen rotation (sway's output transform, set when the kiosk starts)
 * and page zoom (Chrome's device scale factor). Written to kiosk.env, which the kiosk launcher
 * reads; returns true if it changed, so the caller restarts the kiosk.
 */
export async function writeKioskEnv(
  stateDir: string,
  values: { rotation: string; zoom: number },
): Promise<boolean> {
  const path = join(stateDir, 'kiosk.env');
  const text = `PK_ROTATION=${values.rotation}\nPK_ZOOM=${values.zoom}\n`;
  const old = await readFile(path, 'utf8').catch(() => null);
  if (old === text) return false;
  await mkdir(stateDir, { recursive: true });
  await writeFile(path, text);
  return true;
}

/** Restarts the kiosk browser; a polkit rule allows this one unit for `panelkeeper`. */
export async function restartKiosk(): Promise<void> {
  await run('systemctl', ['restart', KIOSK_UNIT], { timeout: 30_000 });
}
