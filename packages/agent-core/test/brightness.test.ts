import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, scheduledBrightness, type DeviceConfig } from '@panelkeeper/protocol';
import { BrightnessFollower } from '../src/brightness.ts';

const config: DeviceConfig = {
  ...DEFAULT_CONFIG,
  timezone: 'Europe/Berlin',
  location: { latitude: 52.5, longitude: 13.4 },
  display: {
    ...DEFAULT_CONFIG.display,
    schedule: [{ from: '23:00', to: '06:30', brightness: 5 }],
    sun: { follow: true, darkBrightness: 30 },
  },
};
const at = (time: string) => new Date(`2026-12-21T${time}:00+01:00`);

/** Ticks every 30 s from after `from` until `to`; returns what it set, and the largest step. */
function run(f: BrightnessFollower, from: string, to: string, start: number) {
  let value = start;
  let step = 0;
  let sets = 0;
  for (let t = at(from).getTime() + 30_000; t <= at(to).getTime(); t += 30_000) {
    const next = f.tick(config, new Date(t));
    if (next === null) continue;
    step = Math.max(step, Math.abs(next - value));
    value = next;
    sets++;
  }
  return { value, step, sets };
}

describe('following the brightness plan', () => {
  it('starts where the plan is, and follows it in small steps', () => {
    const f = new BrightnessFollower();
    expect(f.configured(config, null, at('12:00'))).toBe(70);
    expect(run(f, '12:00', '14:30', 70).sets).toBe(0);
    const dusk = run(f, '14:30', '17:00', 70);
    expect(dusk).toEqual({ value: 30, step: 1, sets: 40 });
    const night = run(f, '17:00', '23:30', 30);
    expect(night.value).toBe(5);
    expect(night.step).toBeLessThanOrEqual(2);
  });

  it('keeps a brightness set by hand until the next fade, then joins it smoothly', () => {
    const f = new BrightnessFollower();
    f.configured(config, null, at('12:00'));
    f.byHand(100, config, at('12:00'));
    expect(run(f, '12:00', '14:30', 100).sets).toBe(0);
    const dusk = run(f, '14:30', '17:00', 100);
    expect(dusk.value).toBe(30);
    expect(dusk.step).toBeLessThanOrEqual(4);
  });

  it('sets it again if it could not be set', () => {
    const f = new BrightnessFollower();
    expect(f.configured(config, null, at('12:00'))).toBe(70);
    f.failed();
    expect(f.tick(config, at('12:01'))).toBe(70);
    expect(f.tick(config, at('12:02'))).toBeNull();
  });

  it('set in the middle of a fade, it outlasts the rest of it', () => {
    const f = new BrightnessFollower();
    f.configured(config, null, at('15:50'));
    f.byHand(80, config, at('15:50'));
    expect(run(f, '15:50', '22:59', 80).sets).toBe(0);
    // But the night ends it, also when the sun is still setting as it starts.
    expect(run(f, '22:59', '23:30', 80).value).toBe(5);
  });

  it('gives a config that asks for something else at once, and leaves the rest alone', () => {
    const f = new BrightnessFollower();
    f.configured(config, null, at('12:00'));
    f.byHand(90, config, at('12:00'));
    expect(f.configured({ ...config, name: 'other' }, config, at('12:01'))).toBeNull();
    expect(f.tick(config, at('12:02'))).toBeNull();
    const brighter = { ...config, display: { ...config.display, brightness: 75 } };
    expect(f.configured(brighter, config, at('12:03'))).toBe(75);
    f.reset();
    expect(f.configured(config, config, at('20:00'))).toBe(
      scheduledBrightness(config, at('20:00')),
    );
  });
});

describe('adjusting to the light in the room', () => {
  const lit: DeviceConfig = {
    ...config,
    display: { ...config.display, light: { follow: true, darkLux: 2, brightLux: 47 } },
  };
  const tick = (f: BrightnessFollower, lux: number | null, time = '20:00') => {
    f.light(lux);
    return f.tick(lit, at(time));
  };
  /** A panel that has been in a room this bright for a while. */
  const settled = (lux: number) => {
    const f = new BrightnessFollower();
    f.light(lux);
    const value = f.configured(lit, null, at('20:00'));
    tick(f, lux);
    tick(f, lux);
    return { f, value };
  };

  it('brightens in small steps when the lamp goes on, and dims when it goes off', () => {
    const { f, value } = settled(2);
    expect(value).toBe(30);
    const up = Array.from({ length: 8 }, () => tick(f, 47));
    expect(up.filter((v) => v !== null).at(-1)).toBe(50);
    expect(up.every((v, i) => v === null || v - (up[i - 1] ?? 30) <= 4)).toBe(true);
    const down = Array.from({ length: 8 }, () => tick(f, 2));
    expect(down.filter((v) => v !== null).at(-1)).toBe(30);
  });

  it('is still while the light wavers a little', () => {
    const { f, value } = settled(20);
    expect(value).toBe(38);
    for (const lux of [21, 19, 22, 18, 20, 22]) expect(tick(f, lux)).toBeNull();
  });

  it('leaves a brightness set by hand alone, and fixed times too', () => {
    const { f } = settled(2);
    f.byHand(80, lit, at('20:00'));
    for (let i = 0; i < 5; i++) expect(tick(f, 47)).toBeNull();
    const night = new BrightnessFollower();
    night.light(47);
    expect(night.configured(lit, null, at('03:00'))).toBe(5);
  });

  it('goes back to the sun alone without a reading, and does at once what is turned on', () => {
    const { f } = settled(47);
    for (let i = 0; i < 5; i++) tick(f, null);
    expect(f.tick(lit, at('20:00'))).toBeNull();
    f.light(47);
    // On again, and an unrelated change after it.
    expect(f.configured(lit, config, at('20:01'))).toBe(50);
    f.light(45);
    expect(f.configured({ ...lit, name: 'other' }, lit, at('20:01'))).toBeNull();
    expect(f.configured(config, lit, at('20:01'))).toBe(30);
  });
});
