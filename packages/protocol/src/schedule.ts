import type { DeviceConfig } from './schemas/config.ts';

/** Whether `timeZone` is an IANA time zone this runtime knows, e.g. `Europe/Berlin`. */
export function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Minutes since local midnight for `now` in `timeZone`; an unknown zone counts as UTC. */
export function localMinutes(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: isTimeZone(timeZone) ? timeZone : 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** True if `minutes` falls in [from, to). Windows may cross midnight; from == to means never. */
export function inWindow(minutes: number, from: string, to: string): boolean {
  const a = toMinutes(from);
  const b = toMinutes(to);
  if (a === b) return false;
  return a < b ? minutes >= a && minutes < b : minutes >= a || minutes < b;
}

/**
 * The brightness the schedule asks for right now: the first matching `display.schedule` entry,
 * else `display.brightness`. Agents evaluate this locally (docs/03-controller.md §6).
 */
export function scheduledBrightness(
  config: Pick<DeviceConfig, 'display' | 'timezone'>,
  now: Date = new Date(),
): number {
  const minutes = localMinutes(now, config.timezone);
  const entry = config.display.schedule.find((e) => inWindow(minutes, e.from, e.to));
  return entry ? entry.brightness : config.display.brightness;
}
