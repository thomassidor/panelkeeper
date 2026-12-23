import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_CONFIG,
  brightnessPlan,
  inWindow,
  localMinutes,
  roomBrightness,
  roomShift,
  sunElevation,
} from '@panelkeeper/protocol';

const brightness = (...args: Parameters<typeof brightnessPlan>) => brightnessPlan(...args).value;

const BERLIN = { latitude: 52.5, longitude: 13.4 };
const TROMSO = { latitude: 69.6, longitude: 19 };
/** Follows the sun from 70 % to 30 %, and shows 5 % at night. */
const config = {
  timezone: 'Europe/Berlin',
  location: BERLIN as typeof BERLIN | null,
  display: {
    ...DEFAULT_CONFIG.display,
    brightness: 70,
    schedule: [{ from: '23:00', to: '06:30', brightness: 5 }],
    sun: { follow: true, darkBrightness: 30 },
  },
};
const noNight = { ...config, display: { ...config.display, schedule: [] } };
const at = (iso: string) => brightnessPlan(config, new Date(iso));

describe('schedule', () => {
  it('handles windows that cross midnight', () => {
    expect(inWindow(23 * 60 + 30, '23:00', '06:30')).toBe(true);
    expect(inWindow(3 * 60, '23:00', '06:30')).toBe(true);
    expect(inWindow(6 * 60 + 30, '23:00', '06:30')).toBe(false);
    expect(inWindow(12 * 60, '23:00', '06:30')).toBe(false);
    expect(inWindow(12 * 60, '08:00', '17:00')).toBe(true);
    expect(inWindow(12 * 60, '08:00', '08:00')).toBe(false);
  });

  it('evaluates in the configured timezone', () => {
    // 22:30 UTC on 10 Dec = 23:30 in Berlin (CET, UTC+1).
    const now = new Date('2026-12-10T22:30:00Z');
    expect(localMinutes(now, 'Europe/Berlin')).toBe(23 * 60 + 30);
    // An unknown zone counts as UTC rather than throwing, as on Android.
    expect(localMinutes(now, 'Europe/Berln')).toBe(localMinutes(now, 'UTC'));
    const config = {
      timezone: 'Europe/Berlin',
      location: null,
      display: {
        ...DEFAULT_CONFIG.display,
        brightness: 70,
        schedule: [{ from: '23:00', to: '06:30', brightness: 5 }],
      },
    };
    expect(brightness(config, now)).toBe(5);
    expect(brightness({ ...config, timezone: 'UTC' }, now)).toBe(70);
  });

  it('knows where the sun is', () => {
    // Sunrise and sunset from almanacs: the sun's centre is 0.83 degrees under the horizon.
    for (const [iso, { latitude, longitude }] of [
      ['2026-12-21T07:15:00Z', BERLIN],
      ['2026-12-21T14:54:00Z', BERLIN],
      ['2026-06-21T02:43:00Z', BERLIN],
      ['2026-06-21T19:33:00Z', BERLIN],
      ['2026-12-21T20:05:00+11:00', { latitude: -33.87, longitude: 151.21 }], // Sydney
    ] as const)
      expect(Math.abs(sunElevation(new Date(iso), latitude, longitude) + 0.83), iso).toBeLessThan(
        0.6,
      );
    const noon = new Date('2026-12-21T10:45:00Z');
    expect(sunElevation(noon, TROMSO.latitude, TROMSO.longitude)).toBeLessThan(0);
    const midnight = new Date('2026-06-21T22:45:00Z');
    expect(sunElevation(midnight, TROMSO.latitude, TROMSO.longitude)).toBeGreaterThan(0);
  });

  it('fades as the sun sets and rises', () => {
    expect(at('2026-12-21T12:00:00+01:00')).toEqual({ value: 70, trend: 0, window: null });
    const dusk = at('2026-12-21T15:54:00+01:00');
    expect(dusk.trend).toBe(-1);
    expect(dusk.value).toBeGreaterThan(45);
    expect(dusk.value).toBeLessThan(55);
    expect(at('2026-12-21T20:00:00+01:00')).toEqual({ value: 30, trend: 0, window: null });
    expect(at('2026-12-21T08:15:00+01:00').trend).toBe(1);
    // Never more than a few percent a minute, all day and over both clock changes.
    for (const day of ['2026-03-29', '2026-10-25', '2026-12-21']) {
      const start = Date.parse(`${day}T00:00:00Z`);
      let last = brightnessPlan(config, new Date(start)).value;
      for (let m = 1; m < 1440; m++) {
        const { value } = brightnessPlan(config, new Date(start + m * 60_000));
        expect(Math.abs(value - last), `${day} + ${m} min`).toBeLessThanOrEqual(5);
        last = value;
      }
    }
  });

  it('puts the schedule before the sun, and fades in and out of it', () => {
    expect(at('2026-12-21T22:59:00+01:00')).toMatchObject({ value: 30, window: null });
    const start = at('2026-12-21T23:05:00+01:00');
    expect(start).toMatchObject({ trend: -1, window: '23:00-06:30' });
    expect(start.value).toBe(20);
    expect(at('2026-12-21T23:15:00+01:00')).toMatchObject({ value: 5, trend: 0 });
    expect(at('2026-06-21T06:45:00+02:00')).toMatchObject({ value: 70, trend: 0, window: null });
  });

  it('copes with a sun that never sets or never rises', () => {
    const north = { ...noNight, location: TROMSO };
    const all = (day: string) =>
      Array.from({ length: 24 }, (_, h) =>
        brightness(north, new Date(Date.parse(`${day}T00:00:00Z`) + h * 3_600_000)),
      );
    // At midsummer it stays 3 degrees up at night, at midwinter 3 degrees down at noon.
    expect(Math.min(...all('2026-06-21'))).toBeGreaterThan(50);
    expect(Math.max(...all('2026-12-21'))).toBeLessThan(50);
    expect(Math.min(...all('2026-12-21'))).toBe(30);
  });

  it('follows the sun only when asked to, and when it knows where it is', () => {
    const evening = new Date('2026-12-21T20:00:00+01:00');
    expect(brightness({ ...config, location: null }, evening)).toBe(70);
    const display = { ...config.display, sun: undefined }; // from an older controller
    expect(brightness({ ...config, display }, evening)).toBe(70);
    const off = { ...config.display, sun: { follow: false, darkBrightness: 30 } };
    expect(brightness({ ...config, display: off }, evening)).toBe(70);
  });

  it('leaves the room out of it unless it is on, taught and measured', () => {
    const light = { follow: true, darkLux: 2, brightLux: 47 };
    const shift = (display: object, lux: number | null = 47) =>
      roomShift({ ...config, display: { ...config.display, light, ...display } }, lux);
    expect(shift({})).toBeCloseTo(20);
    expect(shift({}, null)).toBeNull();
    expect(shift({ light: undefined })).toBeNull();
    expect(shift({ light: { ...light, follow: false } })).toBeNull();
    expect(shift({ light: { ...light, darkLux: null } })).toBeNull();
    expect(shift({ light: { ...light, darkLux: 47 } })).toBeNull();
    expect(shift({ sun: { follow: false, darkBrightness: 30 } })).toBeNull();
  });

  // The Android agent and the admin page work this out in their own code, and are held to the same
  // examples.
  it('agrees with brightness-examples.json', () => {
    const file = new URL('brightness-examples.json', import.meta.url);
    const examples = JSON.parse(readFileSync(file, 'utf8')) as {
      config: Pick<typeof config, 'timezone' | 'location'> & { display: object };
      plans: [iso: string, value: number, trend: number][];
      room?: [iso: string, lux: number, value: number][];
    }[];
    for (const example of examples) {
      const full = {
        ...example.config,
        display: { ...DEFAULT_CONFIG.display, ...example.config.display },
      };
      for (const [iso, value, trend] of example.plans)
        expect(brightnessPlan(full, new Date(iso)), iso).toMatchObject({ value, trend });
      for (const [iso, lux, value] of example.room ?? []) {
        const plan = brightnessPlan(full, new Date(iso));
        expect(roomBrightness(full, plan, roomShift(full, lux)), `${iso}, ${lux} lux`).toBe(value);
      }
    }
  });
});
