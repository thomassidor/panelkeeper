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

/** One clock per time zone: making one takes far longer than reading it. */
const clocks = new Map<string, Intl.DateTimeFormat>();
function clockFor(timeZone: string): Intl.DateTimeFormat {
  let clock = clocks.get(timeZone);
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: isTimeZone(timeZone) ? timeZone : 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    clocks.set(timeZone, clock);
  }
  return clock;
}

/** Minutes since local midnight for `now` in `timeZone`; an unknown zone counts as UTC. */
export function localMinutes(now: Date, timeZone: string): number {
  const parts = clockFor(timeZone).formatToParts(now);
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

/** A change of brightness is spread over this many minutes, however sudden the schedule is. */
export const FADE_MINUTES = 15;

/** The sun's height in degrees (negative below the horizon), to about half a degree (NOAA). */
export function sunElevation(at: Date, latitude: number, longitude: number): number {
  const rad = Math.PI / 180;
  const minutes = at.getUTCHours() * 60 + at.getUTCMinutes() + at.getUTCSeconds() / 60;
  const day = (at.getTime() - Date.UTC(at.getUTCFullYear(), 0, 1)) / 86_400_000;
  const g = ((2 * Math.PI) / 365) * (day - 0.5);
  const equationOfTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(g) -
      0.032077 * Math.sin(g) -
      0.014615 * Math.cos(2 * g) -
      0.040849 * Math.sin(2 * g));
  const declination =
    0.006918 -
    0.399912 * Math.cos(g) +
    0.070257 * Math.sin(g) -
    0.006758 * Math.cos(2 * g) +
    0.000907 * Math.sin(2 * g) -
    0.002697 * Math.cos(3 * g) +
    0.00148 * Math.sin(3 * g);
  const hourAngle = (minutes + equationOfTime + 4 * longitude) / 4 - 180;
  const sine =
    Math.sin(latitude * rad) * Math.sin(declination) +
    Math.cos(latitude * rad) * Math.cos(declination) * Math.cos(hourAngle * rad);
  return Math.asin(Math.max(-1, Math.min(1, sine))) / rad;
}

/** How light it is outside: 1 with the sun 6° up or higher, 0 with it 6° under the horizon. */
const daylight = (elevation: number) => Math.max(0, Math.min(1, (elevation + 6) / 12));

type BrightnessConfig = Pick<DeviceConfig, 'display' | 'timezone' | 'location'>;

/** What the config asks for at one moment, before fading. */
function askedFor(config: BrightnessConfig, at: Date): { value: number; window: string | null } {
  const { display, location } = config;
  const minutes = localMinutes(at, config.timezone);
  const entry = display.schedule.find((e) => inWindow(minutes, e.from, e.to));
  if (entry) return { value: entry.brightness, window: `${entry.from}-${entry.to}` };
  if (!display.sun?.follow || !location) return { value: display.brightness, window: null };
  const light = daylight(sunElevation(at, location.latitude, location.longitude));
  const dark = display.sun.darkBrightness;
  return { value: dark + (display.brightness - dark) * light, window: null };
}

export interface BrightnessPlan {
  /** The brightness to show, faded, in whole percent. */
  value: number;
  /** -1 while it fades down, 1 while it fades up, 0 while it is steady. */
  trend: -1 | 0 | 1;
  /** The `display.schedule` window this moment is in, `from-to`. */
  window: string | null;
}

/**
 * The brightness the config asks for: the first matching `display.schedule` window, else the sun
 * (`display.sun`), else `display.brightness`; averaged over the last `FADE_MINUTES`, so a window
 * fades in from its start and out from its end. It depends only on the config and the time, so an
 * agent that restarts in the middle of a fade carries on where it should be.
 */
export function brightnessPlan(config: BrightnessConfig, now: Date = new Date()): BrightnessPlan {
  const before = (minutes: number) => askedFor(config, new Date(now.getTime() - minutes * 60_000));
  const current = before(0);
  let sum = current.value;
  for (let i = 1; i < FADE_MINUTES; i++) sum += before(i).value;
  // The average moves with what comes into it less what leaves it.
  const change = current.value - before(FADE_MINUTES).value;
  return {
    value: Math.round(sum / FADE_MINUTES),
    trend: Math.abs(change) < 1e-6 ? 0 : change < 0 ? -1 : 1,
    window: current.window,
  };
}

/** The brightness to show now, see `brightnessPlan`. */
export const scheduledBrightness = (config: BrightnessConfig, now: Date = new Date()): number =>
  brightnessPlan(config, now).value;

/** The most the light in the room takes from the brightness, or adds to it, in points. */
export const ROOM_POINTS = 20;

/**
 * What the light in the room adds to the sun's brightness: -20 points at `display.light.darkLux`
 * or darker, 20 at `brightLux` or brighter, and in proportion to the logarithm of the light
 * between them, as eyes see it. `null` if it has no say: off, not taught, or no reading.
 */
export function roomShift(config: BrightnessConfig, lux: number | null): number | null {
  const { light, sun } = config.display;
  if (!light?.follow || !sun?.follow || !config.location || lux === null) return null;
  if (light.darkLux === null || light.brightLux === null) return null;
  const dark = Math.log1p(light.darkLux);
  const bright = Math.log1p(light.brightLux);
  if (bright <= dark) return null;
  const t = Math.max(0, Math.min(1, (Math.log1p(Math.max(0, lux)) - dark) / (bright - dark)));
  return (2 * t - 1) * ROOM_POINTS;
}

/**
 * The plan's brightness with the room's `shift`. The room moves it between the levels for daylight
 * and for after dark, never past them, and not in a `display.schedule` window.
 */
export function roomBrightness(
  config: BrightnessConfig,
  plan: BrightnessPlan,
  shift: number | null,
): number {
  if (shift === null || plan.window !== null) return plan.value;
  const levels = [config.display.brightness, config.display.sun!.darkBrightness, plan.value];
  const value = Math.max(Math.min(...levels), Math.min(Math.max(...levels), plan.value + shift));
  return Math.round(value);
}
