// The app against a real controller with simulated tablets; only Homey itself is fake.
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sleep, startEnv, until, type TestEnv } from '../../controller/test/helpers.ts';
import api from '../api.ts';
import PanelkeeperApp from '../app.ts';
import PanelDevice from '../drivers/panel/device.ts';
import PanelDriver from '../drivers/panel/driver.ts';
import widget from '../widgets/panels/api.ts';
import fake, { FakeHomey, type FakeImage } from './fake-homey.ts';

let env: TestEnv;
let homey: FakeHomey;
let app: PanelkeeperApp;
let driver: PanelDriver;
type FakeAgent = ReturnType<TestEnv['agent']>;
type Panel = PanelDevice & InstanceType<typeof fake.Device>;

const withHomey = <T extends object>(thing: T): T => Object.assign(thing, { homey });

beforeEach(async () => {
  env = await startEnv();
  homey = new FakeHomey();
  app = withHomey(new PanelkeeperApp());
  homey.app = app;
  app.panels.configure(null);
  const grace = { graceMs: 150, graceAfterGapMs: 150 };
  Object.assign(app.panels.timing, { ...grace, downMs: 100, retryMs: 20 });
  homey.settings.set('url', env.url);
  homey.settings.set('token', env.apiToken);
  await app.onInit();
  driver = withHomey(new PanelDriver());
  await driver.onInit();
});
afterEach(async () => {
  for (const d of homey.devices as unknown as Panel[]) d.onUninit();
  app.onUninit();
  await env.close();
});

/** An event as the panel's agent sends it. */
const publishEvent = (a: FakeAgent, name: string, data: object) =>
  env.c.bus.publish({
    type: 'device.event',
    deviceId: a.deviceId!,
    data: { event: name, data },
  });
/** A change of the panel's state. */
const publishPatch = (a: FakeAgent, patch: object) =>
  env.c.bus.publish({ type: 'device.state', deviceId: a.deviceId!, data: { patch } });

const started = (index = 1, platform: 'linux' | 'android' = 'linux') =>
  env.started(index, { platform });
/** Pairs a tablet: what Homey does with an entry of the pairing list. */
const paired = async (a: FakeAgent): Promise<Panel> => {
  const listed = (await driver.onPairListDevices()) as {
    name: string;
    data: { id: string };
    capabilities: string[];
  }[];
  const entry = listed.find((e) => e.data.id === a.deviceId)!;
  const d = withHomey(new PanelDevice()) as Panel;
  Object.assign(d, {
    driver,
    name: entry.name,
    data: entry.data,
    capabilities: [...entry.capabilities],
  });
  homey.devices.push(d);
  await d.onInit();
  await until(() => d.unavailable === null && d.values.has('onoff'), 3000, 'device ready');
  return d;
};
const run = (id: string, device: Panel, args: object = {}, state?: Record<string, unknown>) =>
  homey.run(id, { device, ...args }, state) as Promise<Record<string, FakeImage>>;
const triggered = (id: string) => homey.triggered.filter((t) => t.id === id);
/** What was triggered, but the page loading, which a tablet does whenever its agent starts. */
const triggeredBut = () => homey.triggered.filter((t) => t.id !== 'page_loaded');
const read = async (image: FakeImage): Promise<Buffer> => {
  const s = new PassThrough();
  const [data] = await Promise.all([buffer(s), image.write(s)]);
  return data;
};
const isJpeg = (b: Buffer) => b.subarray(0, 2).toString('hex') === 'ffd8';
const state = (a: FakeAgent) => env.c.store.getState(a.deviceId!)!;

describe('pairing', () => {
  it('lists the tablets with their capabilities', async () => {
    const a = await started();
    expect(await driver.onPairListDevices()).toEqual([
      {
        name: 'sim-1',
        data: { id: a.deviceId },
        capabilities: expect.arrayContaining([
          'onoff',
          'dim',
          'panel_url',
          'measure_battery',
        ]) as string[],
      },
    ]);
  });

  it('explains what is missing', async () => {
    homey.settings.set('token', '');
    await expect(driver.onPairListDevices()).rejects.toThrow(/settings/);
    homey.settings.set('token', 'wrong');
    await expect(driver.onPairListDevices()).rejects.toThrow(/token/);
  });
});

describe('a paired tablet', () => {
  it('shows its state, and follows it', async () => {
    const a = await started();
    const d = await paired(a);
    expect(d.values.get('onoff')).toBe(true);
    await env.api(`/api/v1/devices/${a.deviceId}/commands`, {
      method: 'POST',
      json: { name: 'display.setBrightness', params: { value: 25 } },
    });
    await until(() => d.values.get('dim') === 0.25, 3000, 'dim');
  });

  it('shows the light in the room once the panel reports it', async () => {
    const a = await started();
    const d = await paired(a);
    expect(d.hasCapability('measure_luminance')).toBe(false);
    const light = (lightLux: number) => publishPatch(a, { screen: { lightLux } });
    light(140);
    await until(() => d.values.get('measure_luminance') === 140, 3000, 'light');
    light(0);
    await until(() => d.values.get('measure_luminance') === 0, 3000, 'dark');
  });

  it('is dimmed and turned off from Homey', async () => {
    const a = await started();
    const d = await paired(a);
    await d.use('dim', 0.33);
    await until(() => state(a).screen.brightness === 33);
    await d.use('onoff', false);
    await until(() => state(a).screen.on === false);
    await until(() => d.values.get('onoff') === false);
  });

  it('loses the battery alarm it was paired with', async () => {
    const a = await started();
    const d = await paired(a);
    expect(d.hasCapability('alarm_battery')).toBe(false);
    d.onUninit();
    homey.devices.splice(0);

    // As the app starts with a panel that an older version paired, and no controller to ask.
    app.panels.configure(null);
    const old = withHomey(new PanelDevice()) as Panel;
    Object.assign(old, {
      driver,
      data: d.data,
      capabilities: [...d.capabilities, 'alarm_battery'],
    });
    homey.devices.push(old);
    await old.onInit();
    expect(old.capabilities).toEqual(d.capabilities);
  });

  it('reloads its page with the button', async () => {
    const d = await paired(await started());
    const command = vi.spyOn(d, 'command');
    const before = triggered('page_loaded').length;
    await d.use('button.reload', true);
    expect(command).toHaveBeenCalledWith('kiosk.reload');
    await until(() => triggered('page_loaded').length > before, 3000, 'page loaded again');
  });

  it('goes back to its own page with the button, also from a page shown for a while', async () => {
    const a = await started();
    const d = await paired(a);
    await env.api(`/api/v1/devices/${a.deviceId}/config`, {
      method: 'PATCH',
      json: { kiosk: { url: 'http://127.0.0.1/own' } },
    });
    await until(() => state(a).kiosk.url === 'http://127.0.0.1/own', 3000, 'own page');
    await run('show_url_for', d, { url: 'http://127.0.0.1/doorbell', minutes: 5 });
    await until(() => state(a).kiosk.url === 'http://127.0.0.1/doorbell', 3000, 'shown');
    await d.use('button.own_page', true);
    await until(() => state(a).kiosk.url === 'http://127.0.0.1/own', 3000, 'own page again');
    expect(d.getStoreValue('showUntil')).toBeNull();
  });

  it('has maintenance actions, and only Android lets people leave the kiosk', async () => {
    const d = await paired(await started(1, 'android'));
    const command = vi.spyOn(d, 'command').mockResolvedValue();
    await d.use('button.clear_cache', true);
    await d.use('button.maintenance', true);
    await d.use('button.reboot', true);
    expect(command.mock.calls).toEqual([
      ['kiosk.clearCache'],
      ['kiosk.reload', { hard: true }],
      ['kiosk.maintenance', { minutes: 10 }],
      ['device.reboot'],
    ]);
    const linux = await paired(await started(2));
    expect(linux.hasCapability('button.maintenance')).toBe(false);
    expect(linux.hasCapability('button.reboot')).toBe(true);
  });

  it('shows its screen and camera as pictures', async () => {
    const d = await paired(await started());
    await until(() => d.pictures.size >= 2, 3000, 'pictures');
    for (const image of d.pictures.values()) expect(isJpeg(await read(image))).toBe(true);
  });

  it('shows its camera live, and not also as a picture', async () => {
    await env.close();
    env = await startEnv({ rtspPort: 0 });
    homey.settings.set('url', env.url);
    homey.settings.set('token', env.apiToken);
    const a = await started();
    const d = await paired(a);
    await until(() => d.liveVideos.size > 0, 3000, 'video');
    expect([...d.liveVideos.keys()]).toEqual(['camera-front']);
    // Homey lists every picture and video, so a camera with both would be listed twice.
    expect([...d.pictures.keys()]).toEqual(['screen']);
    const { url } = await d.liveVideos.get('camera-front')!.watch();
    expect(url).toMatch(/^rtsp:\/\/127\.0\.0\.1:\d+\/[\w-]+$/);
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!));
    await expect(d.liveVideos.get('camera-front')!.watch()).rejects.toThrow(/offline/);
  });

  it('shows only pictures if the controller has live video turned off', async () => {
    const d = await paired(await started());
    await until(() => d.pictures.size >= 2, 3000, 'pictures');
    expect(d.liveVideos.size).toBe(0);
  });

  it('keeps a camera as a picture when live video is turned on later', async () => {
    const a = await started();
    const d = await paired(a);
    await until(() => d.pictures.size >= 2, 3000, 'pictures');
    // Homey can't take a picture away again, so adding the video would list the camera twice.
    app.panels.get(a.deviceId!)!.video = true;
    app.panels.emit('change', a.deviceId!);
    await sleep(100);
    expect(d.liveVideos.size).toBe(0);
  });

  it('reads only its own settings again when another panel comes back', async () => {
    const one = await started(1);
    await paired(one);
    const two = await started(2);
    await paired(two);
    await sleep(100);
    const config = vi.spyOn(app.panels.client!, 'config');
    try {
      await one.stop();
      await one.start();
      await until(() => config.mock.calls.some(([id]) => id === one.deviceId), 3000, 'config');
      await sleep(100);
      expect(config.mock.calls.filter(([id]) => id === two.deviceId)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('gives each screenshot its own image, and lets go of old ones', async () => {
    const d = await paired(await started());
    const [first, second] = await Promise.all([
      run('take_screenshot', d),
      run('take_screenshot', d),
    ]);
    expect(first.screenshot).not.toBe(second.screenshot);
    expect(isJpeg(await read(first.screenshot!))).toBe(true);
    for (let i = 0; i < 9; i++) await run('take_screenshot', d);
    expect(first.screenshot!.unregistered).toBe(true);
    expect(second.screenshot!.unregistered).toBe(false);
  });

  it('is renamed in Panelkeeper when renamed in Homey', async () => {
    const a = await started();
    const d = await paired(a);
    await d.onRenamed('  Kitchen  ');
    expect(env.c.store.getDevice(a.deviceId!)!.name).toBe('Kitchen');
    await d.onRenamed('x'.repeat(80)); // the controller takes 64 characters
    expect(env.c.store.getDevice(a.deviceId!)!.name).toBe('x'.repeat(64));
  });

  it('saves its settings in the controller', async () => {
    const a = await started();
    const d = await paired(a);
    await until(() => d.settings.brightness === 70, 3000, 'settings');
    const config = () => env.c.store.getConfig(a.deviceId!)!.config;
    const newSettings = {
      ...d.settings,
      kiosk_url: 'http://127.0.0.1/new',
      night_enabled: true,
      night_from: '22:00',
      night_to: '06:00',
      night_brightness: 5,
      video_encoder: 'tablet',
    };
    expect(d.settings.video_encoder).toBe('auto');
    await d.onSettings({
      oldSettings: {},
      newSettings,
      changedKeys: ['kiosk_url', 'night_enabled', 'video_encoder'],
    });
    expect(config().kiosk.url).toBe('http://127.0.0.1/new');
    expect(config().video).toEqual({ encoder: 'tablet' });
    expect(config().display.schedule).toEqual([{ from: '22:00', to: '06:00', brightness: 5 }]);
    const bad = { ...newSettings, night_from: '9' };
    await expect(
      d.onSettings({ oldSettings: {}, newSettings: bad, changedKeys: ['night_from'] }),
    ).rejects.toThrow(/23:00/);
  });

  describe('Dim at night', () => {
    const evening = { from: '20:00', to: '23:00', brightness: 40 };
    const night = { from: '23:00', to: '06:00', brightness: 5 };
    const schedule = (a: FakeAgent) => env.c.store.getConfig(a.deviceId!)!.config.display.schedule;
    const setSchedule = (a: FakeAgent, windows: object[]) =>
      env.api(`/api/v1/devices/${a.deviceId}/config`, {
        method: 'PATCH',
        json: { display: { schedule: windows } },
      });
    /** Saves settings as Homey does: it keeps what onSettings accepted. */
    const save = async (d: Panel, changed: Record<string, unknown>) => {
      const newSettings = { ...d.settings, ...changed };
      const changedKeys = Object.keys(changed);
      await d.onSettings({ oldSettings: { ...d.settings }, newSettings, changedKeys });
      d.settings = newSettings;
    };
    /** Long enough for the app to hear of a change and read the settings again. */
    const settle = () => sleep(200);

    it('stays off with several windows, and gives them all back', async () => {
      const a = await started();
      const d = await paired(a);
      await setSchedule(a, [evening, night]);
      await until(() => d.settings.night_enabled === true, 3000, 'night on');
      await save(d, { night_enabled: false });
      await settle();
      expect(schedule(a)).toEqual([]);
      expect(d.settings).toMatchObject({ night_enabled: false, night_from: '20:00' });
      // Another change on the admin page doesn't turn it on again.
      await env.api(`/api/v1/devices/${a.deviceId}/config`, {
        method: 'PATCH',
        json: { display: { brightness: 55 } },
      });
      await until(() => d.settings.brightness === 55, 3000, 'settings');
      expect(d.settings.night_enabled).toBe(false);
      await save(d, { night_enabled: true });
      await settle();
      expect(schedule(a)).toEqual([evening, night]);
      expect(d.settings).toMatchObject({ night_enabled: true, night_from: '20:00' });
      expect(d.store).toEqual({});
    });

    it('lets a schedule made on the admin page meanwhile win', async () => {
      const a = await started();
      const d = await paired(a);
      await setSchedule(a, [evening, night]);
      await until(() => d.settings.night_enabled === true, 3000, 'night on');
      await save(d, { night_enabled: false });
      const made = { from: '22:00', to: '07:00', brightness: 1 };
      await setSchedule(a, [made]);
      await until(() => d.settings.night_enabled === true, 3000, 'night on again');
      expect(d.settings.night_from).toBe('22:00');
      await settle();
      expect(d.store).toEqual({});
      await save(d, { night_enabled: false });
      await save(d, { night_enabled: true });
      expect(schedule(a)).toEqual([made]);
    });
  });

  it('gets settings changed on the admin page', async () => {
    const a = await started();
    const d = await paired(a);
    await env.api(`/api/v1/devices/${a.deviceId}/config`, {
      method: 'PATCH',
      json: { display: { brightness: 55 } },
    });
    await until(() => d.settings.brightness === 55, 3000, 'settings');
  });
});

describe('person detection', () => {
  it('is a motion sensor, and a Flow trigger with the camera', async () => {
    const a = await started();
    const d = await paired(a);
    await until(() => d.hasCapability('alarm_motion'), 3000, 'motion sensor');
    const person = (present: boolean) =>
      publishEvent(a, 'person', { cameraId: 'front', present, score: 0.87 });
    person(true);
    await until(() => d.values.get('alarm_motion') === true, 3000, 'motion');
    expect(triggered('person_seen')).toEqual([
      expect.objectContaining({ tokens: { camera: 'Simulated camera', score: 87 } }),
    ]);
    person(false);
    await until(() => d.values.get('alarm_motion') === false, 3000, 'no motion');
    expect(triggered('person_seen')).toHaveLength(1);
  });

  it('clears the motion alarm when the panel or the controller restarts', async () => {
    // A restart loses the "gone" of whoever was there; if they still are, the first picture after
    // the restart says so again.
    const a = await started();
    const d = await paired(a);
    await until(() => d.hasCapability('alarm_motion'), 3000, 'motion sensor');
    const seen = () => publishEvent(a, 'person', { cameraId: 'front', present: true, score: 0.9 });

    // The panel restarts, quicker than the grace before it counts as offline.
    seen();
    await until(() => d.values.get('alarm_motion') === true, 3000, 'motion');
    await a.stop();
    const back = env.agent(1, { credentials: a.credentials });
    await back.start();
    await until(() => d.values.get('alarm_motion') === false, 3000, 'cleared after the panel');
    expect(triggered('went_offline')).toEqual([]);

    // The controller restarts: Homey reconnects with an event id it no longer knows.
    seen();
    await until(() => d.values.get('alarm_motion') === true, 3000, 'motion again');
    Object.assign(env.c.bus, { epoch: 'abcdef01' }); // as after a restart
    for (const res of env.c.streams.keys()) res.destroy();
    await until(() => d.values.get('alarm_motion') === false, 3000, 'cleared after the controller');

    // A dropped connection that loses nothing leaves it alone.
    seen();
    await until(() => d.values.get('alarm_motion') === true, 3000, 'motion a third time');
    for (const res of env.c.streams.keys()) res.destroy();
    await until(() => env.c.streams.size > 0, 3000, 'reconnected');
    await sleep(200);
    expect(d.values.get('alarm_motion')).toBe(true);
    await back.stop();
  });

  it('clears the motion alarm when the app starts', async () => {
    const a = await started();
    const d = await paired(a);
    await until(() => d.hasCapability('alarm_motion'), 3000, 'motion sensor');
    d.onUninit();
    d.values.set('alarm_motion', true); // as Homey kept it
    await d.onInit();
    expect(d.values.get('alarm_motion')).toBe(false);
  });

  it('is turned on in the settings', async () => {
    const a = await started();
    const d = await paired(a);
    await until(() => d.settings.detection_camera === 'off', 3000, 'settings');
    await d.onSettings({
      oldSettings: d.settings,
      newSettings: { ...d.settings, detection_camera: 'front', detection_wake: true },
      changedKeys: ['detection_camera', 'detection_wake'],
    });
    expect(env.c.store.getConfig(a.deviceId!)!.config.detection).toEqual({
      cameraId: 'front',
      where: 'auto',
      wakeScreen: true,
    });
  });
});

describe('person detection from Flows', () => {
  it('turns on and off, keeping the other settings', async () => {
    const a = await started();
    const d = await paired(a);
    const detection = () => env.c.store.getConfig(a.deviceId!)!.config.detection;
    expect(await run('detection_on', d)).toBe(false);

    await run('watch_for_people', d, { camera: 'front' });
    expect(detection()).toEqual({ cameraId: 'front', where: 'auto', wakeScreen: false });
    expect(await run('detection_on', d)).toBe(true);
    await until(() => d.settings.detection_camera === 'front', 3000, 'settings follow');

    await d.onSettings({
      oldSettings: d.settings,
      newSettings: { ...d.settings, detection_where: 'tablet', detection_wake: true },
      changedKeys: ['detection_where', 'detection_wake'],
    });
    await run('watch_for_people', d, { camera: 'off' });
    expect(detection()).toEqual({ cameraId: null, where: 'tablet', wakeScreen: true });
    expect(await run('detection_on', d)).toBe(false);

    await expect(run('watch_for_people', d, { camera: 'rear' })).rejects.toThrow(/no rear camera/);
  });
});

describe('going offline', () => {
  it('makes it unavailable, and tells Flows', async () => {
    const a = await started();
    const d = await paired(a);
    expect(await run('is_online', d)).toBe(true);
    await a.stop();
    await until(() => d.unavailable === 'The panel is offline', 3000, 'unavailable');
    expect(triggered('went_offline')).toHaveLength(1);
    expect(await run('is_online', d)).toBe(false);
    const back = env.agent(1, { credentials: a.credentials });
    await back.start();
    await until(() => d.unavailable === null, 3000, 'available');
    expect(triggered('came_online')).toHaveLength(1);
  });

  it('ignores a short absence, such as an update', async () => {
    const a = await started();
    const d = await paired(a);
    app.panels.timing.graceMs = 2000;
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!));
    const back = env.agent(1, { credentials: a.credentials });
    await back.start();
    await until(() => env.c.hub.isOnline(a.deviceId!));
    expect(d.unavailable).toBeNull();
    expect(triggeredBut()).toEqual([]);
  });

  it('is told apart from the controller being unreachable', async () => {
    const d = await paired(await started());
    const { port } = new URL(env.url);
    await env.close();
    await until(() => d.unavailable?.includes('controller'), 3000, 'unavailable');
    expect(triggered('went_offline')).toEqual([]);
    // Another controller in its place doesn't know this tablet.
    env = await startEnv({ port: Number(port) });
    homey.settings.set('token', env.apiToken);
    await until(() => d.unavailable === 'This panel was removed from Panelkeeper', 5000, 'removed');
  });

  it('notices a tablet that is removed from the controller', async () => {
    const a = await started();
    const d = await paired(a);
    await env.api(`/api/v1/devices/${a.deviceId}`, { method: 'DELETE' });
    await until(() => d.unavailable === 'This panel was removed from Panelkeeper', 3000, 'removed');
  });

  it('also one that was offline when it was removed', async () => {
    const a = await started();
    const d = await paired(a);
    await a.stop();
    await until(() => d.unavailable === 'The panel is offline', 3000, 'offline');
    await env.api(`/api/v1/devices/${a.deviceId}`, { method: 'DELETE' });
    await until(() => d.unavailable === 'This panel was removed from Panelkeeper', 3000, 'removed');
  });
});

describe('Flow triggers', () => {
  it('a touch', async () => {
    const a = await started();
    const d = await paired(a);
    a.touch();
    await until(() => triggered('touched').length === 1, 3000, 'touched');
    expect(triggered('touched')[0]!.device).toBe(d);
  });

  it("a touch, though Homey's clock is ten minutes off the controller's", async () => {
    const now = Date.now.bind(Date);
    // Only Homey's side reads Date.now(); the controller stamps events with new Date().
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 10 * 60_000);
    try {
      app.panels.configure(null); // connects again, to read the controller's clock
      app.panels.configure({ url: env.url, token: env.apiToken });
      const a = await started();
      await paired(a);
      a.touch();
      await until(() => triggered('touched').length === 1, 3000, 'touched');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a page that does not load, but not one from long ago', async () => {
    const a = await started();
    await paired(a);
    const publish = () => publishEvent(a, 'kiosk.error', { url: 'http://x/', message: 'refused' });
    publish();
    await until(() => triggered('page_failed').length === 1, 3000, 'page_failed');
    expect(triggered('page_failed')[0]!.tokens).toEqual({ url: 'http://x/', error: 'refused' });
    app.panels.timing.staleMs = -1;
    publish();
    a.touch();
    await sleep(150);
    expect(triggeredBut()).toHaveLength(1);
  });

  it('the battery dropping below a level', async () => {
    const a = await started();
    const d = await paired(a);
    const level = (n: number) => publishPatch(a, { battery: { level: n } });
    level(30);
    level(19);
    await until(() => triggered('battery_below').length > 0, 3000, 'battery');
    const last = triggered('battery_below').at(-1)!;
    expect(last.tokens).toEqual({ level: 19 });
    const below = (percent: number) =>
      homey.run('battery_below', { device: d, percent }, last.state as Record<string, unknown>);
    expect([below(19), below(20), below(30), below(31)]).toEqual([false, true, true, false]);
  });
});

describe('Flow conditions and actions', () => {
  it('shows a page, for now or for good', async () => {
    const a = await started();
    const d = await paired(a);
    await run('show_url', d, { url: 'http://127.0.0.1/a', persist: false });
    await until(() => d.values.get('panel_url') === 'http://127.0.0.1/a', 3000, 'url');
    expect(await run('url_contains', d, { text: '/A' })).toBe(true);
    expect(await run('url_contains', d, { text: 'other' })).toBe(false);
    const config = () => env.c.store.getConfig(a.deviceId!)!.config;
    expect(config().kiosk.url).not.toBe('http://127.0.0.1/a');
    await run('show_url', d, { url: 'http://127.0.0.1/b', persist: true });
    expect(config().kiosk.url).toBe('http://127.0.0.1/b');
    await run('reload_page', d);
  });

  it('sets the brightness', async () => {
    const a = await started();
    const d = await paired(a);
    await run('set_brightness', d, { brightness: 15, persist: true });
    expect(env.c.store.getConfig(a.deviceId!)!.config.display.brightness).toBe(15);
  });

  it('keeps every brightness within 0 to 100, wherever it comes from', async () => {
    const a = await started();
    const d = await paired(a);
    const sent = vi.spyOn(env.c.hub, 'command');
    const widgetSets = (brightness: unknown) =>
      widget.control({ homey, params: { id: d.getId() }, body: { brightness } } as never);
    try {
      await run('set_brightness', d, { brightness: 250 });
      await run('set_brightness', d, { brightness: 12.4 });
      await d.use('dim', -0.5);
      await widgetSets(1000);
      expect(sent.mock.calls.map(([, , params]) => params.value)).toEqual([100, 12, 0, 100]);
      sent.mockClear();
      const refused = 'The brightness has to be a number from 0 to 100.';
      await expect(run('set_brightness', d, { brightness: NaN })).rejects.toThrow(refused);
      await expect(d.use('dim', NaN)).rejects.toThrow(refused);
      await expect(widgetSets('50')).rejects.toThrow(refused);
      expect(sent).not.toHaveBeenCalled();
    } finally {
      sent.mockRestore();
    }
  });

  it('wakes the screen and turns it off again', async () => {
    const a = await started();
    const d = await paired(a);
    await run('wake_screen', d, { seconds: 1 }); // already on: stays on
    await d.use('onoff', false);
    await until(() => d.values.get('onoff') === false);
    await run('wake_screen', d, { seconds: 0.2 });
    await until(() => state(a).screen.on === true);
    await until(() => state(a).screen.on === false, 3000, 'off again');
  });

  it('stays awake for the last of two Flows that wake it at once', async () => {
    const a = await started();
    const d = await paired(a);
    await d.command('display.setPower', { on: false });
    await until(() => d.values.get('onoff') === false, 3000, 'off');
    await Promise.all([d.wake(0.3), d.wake(1)]);
    await until(() => state(a).screen.on === true, 3000, 'woken');
    await sleep(600);
    expect(state(a).screen.on).toBe(true);
    await until(() => state(a).screen.on === false, 3000, 'off again');
  });

  it('turns the screen off only a while after the last touch', async () => {
    const a = await started();
    const d = await paired(a);
    await d.use('onoff', false);
    await until(() => d.values.get('onoff') === false);
    await run('wake_screen', d, { seconds: 0.4 });
    await sleep(250);
    a.touch();
    await sleep(300);
    expect(state(a).screen.on).toBe(true);
    await until(() => state(a).screen.on === false, 3000, 'off again');
  });

  it('leaves the screen on if it was turned off and on elsewhere meanwhile', async () => {
    const a = await started();
    const d = await paired(a);
    await d.use('onoff', false);
    await until(() => d.values.get('onoff') === false);
    await run('wake_screen', d, { seconds: 0.3 });
    await until(() => d.values.get('onoff') === true, 3000, 'on');
    const sent = vi.spyOn(env.c.hub, 'command');
    try {
      // As the admin page would: off, then on again.
      const screen = (on: boolean) => publishPatch(a, { screen: { on } });
      screen(false);
      await until(() => d.values.get('onoff') === false, 3000, 'off');
      screen(true);
      await sleep(500);
      expect(sent.mock.calls.map(([, name, params]) => [name, params])).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('leaves the screen on if it was not known to be off', async () => {
    const a = await started();
    const d = await paired(a);
    publishPatch(a, { screen: { on: null } });
    await until(() => app.panels.get(a.deviceId!)?.state?.screen?.on === null, 3000, 'unknown');
    const sent = vi.spyOn(env.c.hub, 'command');
    try {
      await run('wake_screen', d, { seconds: 0.2 });
      await sleep(400);
      expect(sent.mock.calls.map(([, name, params]) => [name, params])).toEqual([
        ['display.setPower', { on: true }],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('leaves the screen on if someone turned it on meanwhile', async () => {
    const a = await started();
    const d = await paired(a);
    await d.use('onoff', false);
    await until(() => d.values.get('onoff') === false);
    await run('wake_screen', d, { seconds: 0.2 });
    await d.use('onoff', true);
    await sleep(400);
    expect(state(a).screen.on).toBe(true);
  });

  it('takes pictures of the screen and with the camera', async () => {
    const d = await paired(await started());
    expect(isJpeg(await read((await run('take_screenshot', d)).screenshot!))).toBe(true);
    expect(isJpeg(await read((await run('take_snapshot', d)).snapshot!))).toBe(true);
  });

  it('restarts the panel', async () => {
    const a = await started();
    const d = await paired(a);
    await run('reboot', d);
    await until(() => !a.connected, 3000, 'restart');
  });

  it('says why something did not work', async () => {
    const a = await started();
    const d = await paired(a);
    await a.stop();
    await until(() => !env.c.hub.isOnline(a.deviceId!));
    await expect(run('reload_page', d)).rejects.toThrow(/offline/);
  });
});

describe('the settings page', () => {
  it('tests and saves the connection', async () => {
    await started();
    const body = { url: ` ${env.url}/ `, token: ` ${env.apiToken} ` };
    homey.settings.set('url', '');
    expect(await api.test({ homey, body } as never)).toEqual({ panels: 1 });
    expect(homey.settings.get('url')).toBe(env.url);
  });

  it.each([
    [{ url: 'panelkeeper', token: 'x' }, /https/],
    [{ url: 'http://127.0.0.1:1', token: 'x' }, /reach/],
    [{ url: '', token: '' }, /address/],
    // The saved token goes only to the address it was saved for.
    [{ url: 'http://127.0.0.1:1', token: '' }, /token again/],
  ])('refuses %j', async (body, message) => {
    await expect(api.test({ homey, body } as never)).rejects.toThrow(message);
    expect(homey.settings.get('url')).toBe(env.url);
  });

  it('keeps the panels available when the same connection is saved again', async () => {
    const d = await paired(await started());
    await api.test({ homey, body: { url: env.url, token: '' } } as never);
    expect(app.panels.connected).toBe(true);
    await sleep(50);
    expect(d.unavailable).toBeNull();
  });

  it("doesn't save an address that isn't a controller's", async () => {
    const before = homey.settings.get('url');
    for (const body of ['{"hello":"world"}', '<html>A router</html>']) {
      vi.stubGlobal('fetch', () => Promise.resolve(new Response(body)));
      try {
        await expect(
          api.test({ homey, body: { url: 'http://router.example.com', token: 'x' } } as never),
        ).rejects.toThrow('not as a Panelkeeper controller');
      } finally {
        vi.unstubAllGlobals();
      }
    }
    expect(homey.settings.get('url')).toBe(before);
  });

  it('shows the address, but not the token', async () => {
    expect(await api.connection({ homey } as never)).toEqual({ url: env.url, tokenSaved: true });
    homey.settings.set('token', '');
    expect(await api.connection({ homey } as never)).toEqual({ url: env.url, tokenSaved: false });
  });

  it('keeps the saved token when none is typed', async () => {
    await started();
    expect(await api.test({ homey, body: { url: env.url, token: ' ' } } as never)).toEqual({
      panels: 1,
    });
    expect(homey.settings.get('token')).toBe(env.apiToken);
    homey.settings.set('token', '');
    await expect(api.test({ homey, body: { url: env.url, token: '' } } as never)).rejects.toThrow(
      /Fill in the API token/,
    );
  });
});

describe('the Panels widget', () => {
  const status = (...ids: string[]) =>
    widget.status({ homey, query: { ids: ids.join(',') } } as never);

  it("shows the chosen panels' status, in the order chosen", async () => {
    const one = await paired(await started(1));
    const two = await paired(await started(2));
    one.name = 'Kitchen';
    const { panels } = await status(two.getId(), 'gone', one.getId());
    expect(panels.map((p) => p.name)).toEqual(['sim-2', 'Kitchen']);
    const { brightness, battery, charging, batteryLow, ...rest } = panels[1]!;
    expect(rest).toEqual({
      id: one.getId(),
      name: 'Kitchen',
      problem: null,
      offlineSince: null,
      screenOn: true,
      canShowScreen: true,
      canShowCamera: true,
      canTurnOff: true,
      canDim: true,
    });
    expect([typeof brightness, typeof battery, typeof charging, typeof batteryLow]).toEqual([
      'number',
      'number',
      'boolean',
      'boolean',
    ]);
  });

  it('says when the battery is low', async () => {
    const a = await started();
    const d = await paired(a);
    const low = async () => (await status(d.getId())).panels[0]!.batteryLow;
    const patch = (battery: object) => publishPatch(a, { battery });
    patch({ level: 14, charging: false });
    await until(async () => (await low()) === true, 3000, 'low');
    patch({ charging: true });
    await until(async () => (await low()) === false, 3000, 'charging');
  });

  it('says why a panel is not there', async () => {
    const a = await started();
    const d = await paired(a);
    await a.stop();
    await until(() => d.unavailable !== null, 3000, 'offline');
    const [panel] = (await status(d.getId())).panels;
    expect(panel).toMatchObject({ problem: 'The panel is offline' });
    expect(Date.now() - Date.parse(panel!.offlineSince!)).toBeLessThan(5000);
  });

  it('gets a picture of the screen', async () => {
    const d = await paired(await started());
    const { picture } = await widget.screen({ homey, params: { id: d.getId() } } as never);
    expect(picture).toMatch(/^data:image\/jpeg;base64,\/9j\//);
    await expect(widget.screen({ homey, params: { id: 'gone' } } as never)).rejects.toThrow(
      /removed/,
    );
  });

  it('gets a picture from the camera', async () => {
    const d = await paired(await started());
    const { picture } = await widget.camera({ homey, params: { id: d.getId() } } as never);
    expect(picture).toMatch(/^data:image\/jpeg;base64,\/9j\//);
  });

  it('turns the screen off and dims it', async () => {
    const a = await started();
    const d = await paired(a);
    const control = (body: object) =>
      widget.control({ homey, params: { id: d.getId() }, body } as never);
    await control({ brightness: 30 });
    await until(() => state(a).screen.brightness === 30, 3000, 'dimmed');
    await control({ on: false });
    await until(() => state(a).screen.on === false, 3000, 'off');
    await control({ on: true });
    await until(() => state(a).screen.on === true, 3000, 'on');
  });

  it('is told when a panel changes', async () => {
    const a = await started();
    await paired(a);
    homey.realtime.length = 0;
    publishPatch(a, { screen: { brightness: 12 } });
    await until(() => homey.realtime.some((r) => r.event === 'panels'), 3000, 'realtime');
  });
});

describe('more Flow cards', () => {
  it('a page that loaded, with its title', async () => {
    const a = await started();
    await paired(a);
    publishEvent(a, 'kiosk.loaded', { url: 'http://x/', title: 'Kitchen' });
    const loaded = () => triggered('page_loaded').map((t) => t.tokens);
    await until(
      () => loaded().some((t) => JSON.stringify(t) === '{"url":"http://x/","title":"Kitchen"}'),
      3000,
      'page_loaded',
    );
  });

  it('someone who left', async () => {
    const a = await started();
    await paired(a);
    publishEvent(a, 'person', { cameraId: 'front', present: false });
    await until(() => triggered('person_left').length === 1, 3000, 'person_left');
    expect(triggered('person_left')[0]!.tokens).toEqual({ camera: expect.any(String) as string });
    expect(triggered('person_seen')).toEqual([]);
  });

  it('an update that failed, which needs attention until another update', async () => {
    const a = await started();
    const d = await paired(a);
    expect(d.values.get('alarm_generic')).toBe(false);
    publishEvent(a, 'agent.updateFailed', { version: '9.9.9', error: 'bad signature' });
    await until(() => triggered('update_failed').length === 1, 3000, 'update_failed');
    expect(triggered('update_failed')[0]!.tokens).toEqual({
      version: '9.9.9',
      error: 'bad signature',
    });
    await until(() => d.values.get('alarm_generic') === true, 3000, 'alarm on');
    await a.stop();
    await a.start(); // the same version again: still needs attention
    await until(() => d.unavailable === null, 3000, 'back');
    await sleep(100);
    expect(d.values.get('alarm_generic')).toBe(true);
    publishEvent(a, 'agent.updating', { version: '9.9.10' });
    await until(() => d.values.get('alarm_generic') === false, 3000, 'alarm off');
  });

  it('a page that fails needs attention until it loads', async () => {
    const a = await started();
    const d = await paired(a);
    publishPatch(a, { kiosk: { loaded: false, lastError: 'refused' } });
    await until(() => d.values.get('alarm_generic') === true, 3000, 'alarm on');
    publishPatch(a, { kiosk: { loaded: true, lastError: null } });
    await until(() => d.values.get('alarm_generic') === false, 3000, 'alarm off');
  });

  it('whether it is charging', async () => {
    const a = await started();
    const d = await paired(a);
    publishPatch(a, { battery: { charging: true } });
    await until(() => run('is_charging', d), 3000, 'charging');
    publishPatch(a, { battery: { charging: false } });
    await until(async () => !(await run('is_charging', d)), 3000, 'not charging');
  });

  it('whether the battery is below a level', async () => {
    const a = await started();
    const d = await paired(a);
    publishPatch(a, { battery: { level: 14 } });
    await until(() => d.values.get('measure_battery') === 14, 3000, 'level');
    const below = async (percent: number) => await run('battery_is_below', d, { percent });
    expect([await below(14), await below(15), await below(100)]).toEqual([false, true, true]);
    publishPatch(a, { battery: { level: null } });
    await until(async () => !(await below(100)), 3000, 'an unknown level is not below any');
  });

  it('clears the cache and reloads, and lets people leave the kiosk', async () => {
    const d = await paired(await started(1, 'android'));
    const sent = vi.spyOn(env.c.hub, 'command');
    try {
      await run('clear_cache', d);
      await run('maintenance', d, { minutes: 5 });
      expect(sent.mock.calls.map(([, name, params]) => [name, params])).toEqual([
        ['kiosk.clearCache', {}],
        ['kiosk.reload', { hard: true }],
        ['kiosk.maintenance', { minutes: 5 }],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('shows a page for a while, then its own page again', async () => {
    const a = await started();
    const d = await paired(a);
    const own = state(a).kiosk.url;
    d.minuteMs = 50;
    await run('show_url_for', d, { url: 'http://127.0.0.1/doorbell', minutes: 2 });
    await until(() => state(a).kiosk.url === 'http://127.0.0.1/doorbell', 3000, 'shown');
    await until(() => state(a).kiosk.url === own, 3000, 'back');
    // Another page shown meanwhile stays.
    await run('show_url_for', d, { url: 'http://127.0.0.1/doorbell', minutes: 2 });
    await run('show_url', d, { url: 'http://127.0.0.1/other' });
    await sleep(200);
    expect(state(a).kiosk.url).toBe('http://127.0.0.1/other');
  });

  it('still goes back when another page could not be shown meanwhile', async () => {
    const a = await started();
    const d = await paired(a);
    const own = state(a).kiosk.url;
    d.minuteMs = 200;
    await run('show_url_for', d, { url: 'http://127.0.0.1/doorbell', minutes: 2 });
    await until(() => state(a).kiosk.url === 'http://127.0.0.1/doorbell', 3000, 'shown');
    await expect(run('show_url', d, { url: 'no address' })).rejects.toThrow();
    await until(() => state(a).kiosk.url === own, 3000, 'back');
  });

  it('tries going back again if it fails', async () => {
    const a = await started();
    const d = await paired(a);
    const own = state(a).kiosk.url;
    d.minuteMs = 100;
    const command = vi.spyOn(d, 'command');
    await run('show_url_for', d, { url: 'http://127.0.0.1/doorbell', minutes: 2 });
    await until(() => state(a).kiosk.url === 'http://127.0.0.1/doorbell', 3000, 'shown');
    command.mockClear();
    command.mockRejectedValueOnce(new Error('no answer'));
    await until(() => state(a).kiosk.url === own, 3000, 'back');
    expect(command).toHaveBeenCalledTimes(2);
    await until(() => !('showUntil' in d.store), 1000, 'forgotten');
  });

  it('shows its own page again after a while, also if the app restarted meanwhile', async () => {
    const a = await started();
    const d = await paired(a);
    const own = state(a).kiosk.url;
    d.minuteMs = 100;
    await run('show_url_for', d, { url: 'http://127.0.0.1/doorbell', minutes: 2 });
    await until(() => state(a).kiosk.url === 'http://127.0.0.1/doorbell', 3000, 'shown');
    d.onUninit(); // the app stops, and starts again
    await d.onInit();
    await until(() => state(a).kiosk.url === own, 3000, 'back');
    expect(d.store).not.toHaveProperty('showUntil');
  });

  it('an event from long ago still changes the alarms, but starts no Flow', async () => {
    const a = await started();
    const d = await paired(a);
    await until(() => d.hasCapability('alarm_motion'), 3000, 'motion sensor');
    app.panels.timing.staleMs = -1;
    publishEvent(a, 'person', { cameraId: 'front', present: true, score: 0.9 });
    publishEvent(a, 'agent.updateFailed', { version: '9.9.9', error: 'bad signature' });
    await until(() => d.values.get('alarm_motion') === true, 3000, 'motion');
    await until(() => d.values.get('alarm_generic') === true, 3000, 'needs attention');
    expect(triggeredBut()).toEqual([]);
  });
});
