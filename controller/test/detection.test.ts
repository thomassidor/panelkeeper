// Person detection on the controller, for tablets that can't do it, with a stand-in for the model.
// Needs ffmpeg, which turns the simulated camera's pictures into the model's input.
import { afterEach, describe, expect, it } from 'vitest';
import type { PersonDetector } from '@panelkeeper/detect';
import type { FakeAgentOptions } from '@panelkeeper/simulator';
import { startEnv, until, type TestEnv } from './helpers.ts';

let env: TestEnv;
afterEach(() => env.close());

/** Whether the stand-in model sees someone, and how many pictures it was shown. */
const scene = { person: false, looked: 0 };
const detector = {
  detect: () => {
    scene.looked++;
    return Promise.resolve(scene.person ? [{ score: 0.8, x: 0, y: 0, width: 9, height: 9 }] : []);
  },
  close: () => Promise.resolve(),
} as unknown as PersonDetector;

const start = async () => {
  scene.person = false;
  scene.looked = 0;
  env = await startEnv(
    {},
    {
      detection: { detector: () => Promise.resolve(detector), goneAfterMs: 300, retryAfterMs: 100 },
    },
  );
};

const tablet = async (opts: Partial<FakeAgentOptions> = {}) => {
  const a = env.agent(1, { enrollmentToken: await env.enrollToken(), ...opts });
  const ready = new Promise((r) => a.once('config', r));
  await a.start();
  await ready;
  return a;
};

const detect = (deviceId: string, detection: object) =>
  env.api(`/api/v1/devices/${deviceId}/config`, { method: 'PATCH', json: { detection } });

/** The `person` events the controller published. */
const personEvents = () => {
  const seen: unknown[] = [];
  env.c.bus.subscribe((e) => {
    if (e.event.type === 'device.event' && e.event.data.event === 'person')
      seen.push(e.event.data.data);
  });
  return seen;
};

describe('person detection on the controller', () => {
  it('watches the camera the config names, and reports who comes and goes', async () => {
    await start();
    const events = personEvents();
    const a = await tablet();
    expect(env.c.detection.active()).toEqual([]);
    expect((await detect(a.deviceId!, { cameraId: 'front' })).status).toBe(200);
    await until(() => scene.looked > 0, 5000, 'pictures looked at');
    expect(env.c.detection.active()).toEqual([{ deviceId: a.deviceId, cameraId: 'front' }]);
    scene.person = true;
    await until(() => events.length === 1, 5000, 'someone came');
    expect(events[0]).toEqual({ cameraId: 'front', present: true, score: 0.8 });
    scene.person = false;
    await until(() => events.length === 2, 5000, 'they left');
    expect(events[1]).toMatchObject({ cameraId: 'front', present: false });

    await detect(a.deviceId!, { cameraId: null });
    expect(env.c.detection.active()).toEqual([]);
    await until(() => env.c.relay.activeStreams().length === 0, 3000, 'camera off');
  });

  it("leaves it to a tablet that can, unless it's told to do it", async () => {
    await start();
    const a = await tablet({ capabilities: (all) => [...all, 'camera.detect'] });
    await detect(a.deviceId!, { cameraId: 'front' });
    expect(env.c.detection.active()).toEqual([]);
    await detect(a.deviceId!, { where: 'controller' });
    expect(env.c.detection.active()).toHaveLength(1);
    await detect(a.deviceId!, { where: 'tablet' });
    expect(env.c.detection.active()).toEqual([]);
  });

  it('ignores a camera the tablet does not have', async () => {
    await start();
    const a = await tablet();
    await detect(a.deviceId!, { cameraId: 'back' });
    expect(env.c.detection.active()).toEqual([]);
  });

  it('wakes the screen when someone comes, and turns it off again after', async () => {
    await start();
    const a = await tablet();
    await env.api(`/api/v1/devices/${a.deviceId}/commands`, {
      method: 'POST',
      json: { name: 'display.setPower', params: { on: false } },
    });
    await until(() => env.c.store.getState(a.deviceId!)?.screen.on === false, 3000, 'off');
    await detect(a.deviceId!, { cameraId: 'front', wakeScreen: true });
    scene.person = true;
    await until(() => env.c.store.getState(a.deviceId!)?.screen.on === true, 5000, 'woken');
    scene.person = false;
    await until(() => env.c.store.getState(a.deviceId!)?.screen.on === false, 5000, 'off again');
  });

  it('stops when the tablet goes offline and starts again when it is back', async () => {
    await start();
    const a = await tablet();
    await detect(a.deviceId!, { cameraId: 'front' });
    expect(env.c.detection.active()).toHaveLength(1);
    await a.stop();
    await until(() => env.c.detection.active().length === 0, 3000, 'stopped');
    const ready = new Promise((r) => a.once('config', r));
    await a.start();
    await ready;
    await until(() => env.c.detection.active().length === 1, 3000, 'started again');
  });
});
