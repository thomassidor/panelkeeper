import { join } from 'node:path';
import { list, readAttr, readNumber } from './sysfs.ts';

/**
 * Light channels of the kernel's IIO sensors, best first: `_input` is lux already; `_raw` becomes
 * lux with its offset and scale. Some sensors only give an intensity, which rises and falls with
 * the light but isn't calibrated.
 */
const CHANNELS = ['in_illuminance', 'in_illuminance0', 'in_intensity_both'];

/** The tablet's ambient light sensor, through `/sys/bus/iio`. */
export class LightSensor {
  /** The sensor's name once one was found, for the log. */
  name: string | null = null;
  private readonly base: string;
  private found: { dir: string; channel: string } | null = null;

  constructor(sys: string) {
    this.base = join(sys, 'bus/iio/devices');
  }

  /** Lux, or `null` without a sensor. Looks again each time: the driver may load after us. */
  async read(): Promise<number | null> {
    if (this.found) {
      const lux = await readLux(this.found.dir, this.found.channel);
      if (lux !== null) return lux;
      this.found = null;
    }
    const devices = await list(this.base);
    for (const channel of CHANNELS) {
      for (const device of devices) {
        const dir = join(this.base, device);
        const lux = await readLux(dir, channel);
        if (lux === null) continue;
        this.found = { dir, channel };
        this.name = (await readAttr(dir, 'name')) ?? device;
        return lux;
      }
    }
    return null;
  }
}

async function readLux(dir: string, channel: string): Promise<number | null> {
  const lux = await readNumber(dir, `${channel}_input`);
  if (lux !== null) return lux;
  const raw = await readNumber(dir, `${channel}_raw`);
  if (raw === null) return null;
  const offset = (await readNumber(dir, `${channel}_offset`)) ?? 0;
  const scale = (await readNumber(dir, `${channel}_scale`)) ?? 1;
  return (raw + offset) * scale;
}
