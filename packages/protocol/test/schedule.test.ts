import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, inWindow, localMinutes, scheduledBrightness } from '@panelkeeper/protocol';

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
      display: {
        ...DEFAULT_CONFIG.display,
        brightness: 70,
        schedule: [{ from: '23:00', to: '06:30', brightness: 5 }],
      },
    };
    expect(scheduledBrightness(config, now)).toBe(5);
    expect(scheduledBrightness({ ...config, timezone: 'UTC' }, now)).toBe(70);
  });
});
