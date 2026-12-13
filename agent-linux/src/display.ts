import { join } from 'node:path';
import { list, readAttr, readNumber, writeAttr } from './sysfs.ts';

/** Preferred backlight interfaces, most direct first (see the kernel's sysfs-class-backlight). */
const TYPE_ORDER = ['raw', 'platform', 'firmware'];

export interface Backlight {
  name: string;
  dir: string;
  max: number;
}

/** Finds the backlight to drive; `null` in a VM or on hardware without one. */
export async function findBacklight(sys: string): Promise<Backlight | null> {
  const base = join(sys, 'class/backlight');
  const found: (Backlight & { rank: number })[] = [];
  for (const name of await list(base)) {
    const dir = join(base, name);
    const max = await readNumber(dir, 'max_brightness');
    if (!max || max <= 0) continue;
    const type = (await readAttr(dir, 'type')) ?? 'raw';
    const rank = TYPE_ORDER.indexOf(type);
    found.push({ name, dir, max, rank: rank < 0 ? TYPE_ORDER.length : rank });
  }
  found.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  const best = found[0];
  return best ? { name: best.name, dir: best.dir, max: best.max } : null;
}

/** Percent → raw value. Anything above 0 % stays visibly lit (at least 1). */
export function percentToRaw(percent: number, max: number): number {
  if (percent <= 0) return 0;
  return Math.max(1, Math.round((percent / 100) * max));
}

/**
 * Brightness and power through the backlight. "Off" sets brightness 0 and, with
 * `offMode: 'off'`, also powers the backlight down (`bl_power` 4); the panel keeps the picture,
 * so the kiosk page also gets a black overlay that swallows the wake-up touch.
 */
export class Display {
  readonly backlight: Backlight | null;
  private brightness = 100;
  private on = true;

  constructor(backlight: Backlight | null) {
    this.backlight = backlight;
  }

  async setBrightness(percent: number): Promise<void> {
    this.brightness = percent;
    if (this.on && this.backlight) {
      await writeAttr(percentToRaw(percent, this.backlight.max), this.backlight.dir, 'brightness');
    }
  }

  async setPower(on: boolean, offMode: 'black' | 'off'): Promise<void> {
    this.on = on;
    const bl = this.backlight;
    if (!bl) return;
    const hasPower = (await readAttr(bl.dir, 'bl_power')) !== null;
    if (on) {
      if (hasPower) await writeAttr(0, bl.dir, 'bl_power');
      await writeAttr(percentToRaw(this.brightness, bl.max), bl.dir, 'brightness');
    } else {
      await writeAttr(0, bl.dir, 'brightness');
      if (offMode === 'off' && hasPower) await writeAttr(4, bl.dir, 'bl_power');
    }
  }
}
