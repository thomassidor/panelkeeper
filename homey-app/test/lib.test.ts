import { describe, expect, it } from 'vitest';
import { SseParser } from '../lib/sse.ts';
import {
  capabilitiesFor,
  capabilityValues,
  configPatch,
  settingsFromConfig,
} from '../lib/mapping.ts';
import type { PanelConfig, PanelInfo } from '../lib/controller.ts';
import { translator } from '../lib/i18n.ts';

describe('SseParser', () => {
  const text =
    ': connected\n\nid: a-1\nevent: device.online\ndata: {"x":1}\n\nevent: resync\ndata: {}\n\n';
  const expected = [
    { id: 'a-1', event: 'device.online', data: '{"x":1}' },
    { id: null, event: 'resync', data: '{}' },
  ];

  it('reads events and skips comments', () => {
    expect(new SseParser().push(Buffer.from(text))).toEqual(expected);
  });

  it('copes with any chunking, also inside a character', () => {
    const bytes = Buffer.from(text.replace('"x":1', '"x":"å"'));
    const parser = new SseParser();
    const events = [...bytes].flatMap((b) => parser.push(Uint8Array.of(b)));
    expect(events).toEqual([{ ...expected[0], data: '{"x":"å"}' }, expected[1]]);
  });

  it('accepts CRLF and joins data lines', () => {
    const events = new SseParser().push(Buffer.from('event: e\r\ndata: 1\r\ndata:2\r\n\r\n'));
    expect(events).toEqual([{ id: null, event: 'e', data: '1\n2' }]);
  });

  it('takes the line separators JSON leaves as they are', () => {
    const data = JSON.stringify({ title: 'a\u2028b\u2029c' });
    const events = new SseParser().push(new TextEncoder().encode(`data: ${data}\n\n`));
    expect(events.map((e) => e.data)).toEqual([data]);
  });

  it('drops an event without data', () => {
    expect(new SseParser().push(Buffer.from('event: e\n\n'))).toEqual([]);
  });
});

const info = (over: Partial<PanelInfo> = {}): PanelInfo => ({
  id: 'dev_1',
  name: 'Hallway',
  platform: 'linux',
  online: true,
  capabilities: ['display.brightness', 'display.power', 'kiosk', 'screen.capture'],
  cameras: [],
  state: {
    screen: { on: true, brightness: 40 },
    kiosk: { url: 'http://x/', title: 'X', loaded: true, lastError: null },
    battery: { level: 78, charging: true, temperatureC: null },
  },
  ...over,
});

describe('capabilities', () => {
  it('follow what the panel reports', () => {
    expect(capabilitiesFor(info())).toEqual([
      'onoff',
      'dim',
      'panel_url',
      'alarm_generic',
      'measure_battery',
      'alarm_battery',
      'panel_charging',
      'button.reload',
      'button.own_page',
      'button.clear_cache',
    ]);
    expect(capabilitiesFor(info({ capabilities: ['kiosk'], state: null }))).toEqual([
      'panel_url',
      'alarm_generic',
      'button.reload',
      'button.own_page',
      'button.clear_cache',
    ]);
    const warm = info();
    warm.state!.battery!.temperatureC = 31;
    expect(capabilitiesFor(warm)).toContain('measure_temperature');
    const withSensor = (lightLux: number | null) =>
      info({ state: { screen: { on: true, brightness: 40, lightLux } } });
    expect(capabilitiesFor(withSensor(0))).toContain('measure_luminance'); // dark is a reading
    expect(capabilitiesFor(withSensor(null))).not.toContain('measure_luminance');
  });

  it('get their values from the state', () => {
    expect(capabilityValues(info().state)).toMatchObject({
      onoff: true,
      dim: 0.4,
      panel_url: 'http://x/',
      measure_battery: 78,
      alarm_battery: false,
      panel_charging: true,
      measure_temperature: null,
      measure_luminance: null,
    });
    expect(capabilityValues({ screen: { lightLux: 140 } }).measure_luminance).toBe(140);
    expect(Object.values(capabilityValues(null)).every((v) => v === null)).toBe(true);
  });

  it.each([
    [14, false, true],
    [14, true, false],
    [14, null, true],
    [15, false, false],
    [null, false, null],
  ])('battery alarm at %s %%, charging %s: %s', (level, charging, alarm) => {
    const state = { battery: { level, charging, temperatureC: null } };
    expect(capabilityValues(state).alarm_battery).toBe(alarm);
  });
});

describe('device settings', () => {
  const config = (schedule: PanelConfig['display']['schedule'] = []): PanelConfig => ({
    kiosk: { url: 'http://x/' },
    display: { brightness: 70, schedule, offMode: 'black' },
  });
  const night = { from: '22:00', to: '06:00', brightness: 5 };
  const settings = {
    kiosk_url: 'http://x/',
    brightness: 70,
    off_mode: 'black',
    video_encoder: 'auto',
    detection_camera: 'off',
    detection_where: 'auto',
    detection_wake: false,
    night_enabled: true,
    night_from: '22:00',
    night_to: '06:00',
    night_brightness: 5,
  };

  it('come from the config', () => {
    expect(settingsFromConfig(config([night]))).toEqual(settings);
    // The times stay as they were in Homey when the night is turned off.
    expect(settingsFromConfig(config())).toEqual({
      kiosk_url: 'http://x/',
      brightness: 70,
      off_mode: 'black',
      video_encoder: 'auto',
      detection_camera: 'off',
      detection_where: 'auto',
      detection_wake: false,
      night_enabled: false,
    });
  });

  it('pick the camera to watch for people by its side', () => {
    const venue = [
      { id: 'video0', label: 'Front camera' },
      { id: 'video2', label: 'Rear camera' },
    ];
    const unnamed = [
      { id: 'a', label: 'HD Webcam' },
      { id: 'b', label: 'HD Webcam 2' },
    ];
    const watching = (cameraId: string | null) => ({
      ...config(),
      detection: { cameraId, where: 'tablet', wakeScreen: true },
    });
    expect(settingsFromConfig(watching('video2'), venue)).toMatchObject({
      detection_camera: 'rear',
      detection_where: 'tablet',
      detection_wake: true,
    });
    expect(settingsFromConfig(watching('a'), unnamed).detection_camera).toBe('front');
    expect(settingsFromConfig(watching(null), venue).detection_camera).toBe('off');

    const chosen = { ...settings, detection_camera: 'rear', detection_wake: true };
    expect(configPatch(chosen, ['detection_camera'], config(), venue)).toEqual({
      detection: { cameraId: 'video2' },
    });
    expect(configPatch(chosen, ['detection_camera'], config(), unnamed)).toMatchObject({
      detection: { cameraId: 'b' },
    });
    // The camera stays the one it is, also one that isn't the first on its side.
    expect(configPatch(chosen, ['detection_wake', 'detection_where'], config(), venue)).toEqual({
      detection: { where: 'auto', wakeScreen: true },
    });
    expect(() => configPatch(chosen, ['detection_camera'], config(), [venue[0]!])).toThrow(
      'error.noRearCamera',
    );
  });

  it('become a patch of only what changed', () => {
    expect(configPatch(settings, ['kiosk_url'], config())).toEqual({ kiosk: { url: 'http://x/' } });
    expect(configPatch(settings, ['brightness', 'off_mode'], config())).toEqual({
      display: { brightness: 70, offMode: 'black' },
    });
    expect(configPatch(settings, [], config())).toEqual({});
  });

  it('turn the night on, change it and turn it off', () => {
    const late = { from: '10:00', to: '11:00', brightness: 90 };
    expect(configPatch(settings, ['night_enabled'], config())).toEqual({
      display: { schedule: [night] },
    });
    const changed = { ...settings, night_to: '07:00' };
    expect(configPatch(changed, ['night_to'], config([night, late]))).toEqual({
      display: { schedule: [{ ...night, to: '07:00' }, late] },
    });
    const off = { ...settings, night_enabled: false };
    expect(configPatch(off, ['night_enabled'], config([night, late]))).toEqual({
      display: { schedule: [late] },
    });
    expect(configPatch({ ...off, night_to: '07:00' }, ['night_to'], config([]))).toEqual({});
  });

  it.each(['7:00', '24:00', 'late', ''])('refuse "%s" as a time', (time) => {
    const bad = { ...settings, night_from: time };
    expect(() => configPatch(bad, ['night_from'], config([night]))).toThrow('error.time');
  });
});

describe('translator', () => {
  it("calls Homey's __ on Homey, with the tags", () => {
    const homey = {
      language: 'en',
      __(key: string, tags?: object) {
        return `${this.language}:${key}:${JSON.stringify(tags)}`;
      },
    };
    expect(translator({ homey })('error.time', { n: 1 })).toBe('en:error.time:{"n":1}');
  });

  it('finds the homey when called, as an app gets it after its fields are made', () => {
    const app: { homey?: { __(key: string): string } } = {};
    const t = translator(app as { homey: { __(key: string): string } });
    app.homey = { __: (key) => `[${key}]` };
    expect(t('error.time')).toBe('[error.time]');
  });
});
