import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  PersonDetector,
  PersonWatch,
  Presence,
  SIZE,
  findPeople,
  toInput,
  type Person,
} from '../src/index.ts';

const ROWS = 3549; // 52² + 26² + 13² grid cells
const ROW = 85;

/** A model output with nothing in it, and a way to put something in a grid cell. */
function output() {
  const data = new Float32Array(ROWS * ROW);
  const cellRow = (stride: number, gx: number, gy: number) => {
    let row = 0;
    for (const s of [8, 16, 32]) {
      if (s === stride) return row + gy * (SIZE / s) + gx;
      row += (SIZE / s) ** 2;
    }
    throw new Error('no such stride');
  };
  const put = (
    stride: number,
    gx: number,
    gy: number,
    o: { w: number; h: number; obj: number; cls: number; klass?: number },
  ) => {
    const at = cellRow(stride, gx, gy) * ROW;
    data.set([0.5, 0.5, Math.log(o.w / stride), Math.log(o.h / stride), o.obj], at);
    data[at + 5 + (o.klass ?? 0)] = o.cls;
  };
  return { data, put };
}

/** A JPEG of ffmpeg's test picture: no people in it. */
const testPicture = (size = '640x360') =>
  execFileSync('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}`],
    ...['-frames:v', '1', '-f', 'mjpeg', 'pipe:1'],
  ]);

describe('the model output', () => {
  it('gives the people in it, where they are, without the overlapping guesses', () => {
    const { data, put } = output();
    put(8, 10, 20, { w: 40, h: 120, obj: 0.9, cls: 0.9 }); // a person
    put(8, 11, 20, { w: 40, h: 120, obj: 0.8, cls: 0.8 }); // the same one again
    put(32, 2, 2, { w: 64, h: 200, obj: 0.7, cls: 0.8 }); // another
    put(16, 5, 5, { w: 50, h: 50, obj: 0.99, cls: 0.99, klass: 2 }); // a car
    put(16, 9, 9, { w: 50, h: 150, obj: 0.6, cls: 0.6 }); // not sure enough
    const people = findPeople(data);
    expect(people.map((p) => +p.score.toFixed(2))).toEqual([0.81, 0.56]);
    const first = people[0] as Person;
    expect([first.x, first.y, first.width, first.height].map((n) => Math.round(n))).toEqual([
      64, 104, 40, 120,
    ]);
    expect(findPeople(data, 0.3)).toHaveLength(3);
  });

  it('refuses an output of the wrong size', () => {
    expect(() => findPeople(new Float32Array(10))).toThrow(/unexpected/);
  });

  it('is fed planes of blue, green and red', () => {
    const bgr = new Uint8Array(SIZE * SIZE * 3);
    bgr.set([1, 2, 3], 0);
    const input = toInput(bgr);
    expect([input[0], input[SIZE * SIZE], input[2 * SIZE * SIZE]]).toEqual([1, 2, 3]);
    expect(() => toInput(new Uint8Array(5))).toThrow(/bytes/);
  });
});

describe('presence', () => {
  it('comes at the first sighting and goes a quiet while after the last', () => {
    const p = new Presence(60_000);
    expect(p.update(null, 0)).toBeNull();
    expect(p.update(0.8, 1000)).toBe(true);
    expect(p.update(0.7, 2000)).toBeNull();
    expect(p.update(null, 50_000)).toBeNull();
    expect(p.tick(61_999)).toBeNull();
    expect(p.tick(62_000)).toBe(false);
    expect(p.tick(70_000)).toBeNull();
    expect(p.update(0.9, 80_000)).toBe(true);
    expect(p.stop()).toBe(false);
    expect(p.stop()).toBeNull();
  });
});

describe('watching a camera', () => {
  it('finds no one in a test picture, quickly enough', async () => {
    const detector = await PersonDetector.load();
    const bgr = execFileSync(
      'ffmpeg',
      [
        ...['-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0'],
        ...['-vf', `scale=${SIZE}:${SIZE},format=bgr24`, '-f', 'rawvideo', 'pipe:1'],
      ],
      { input: testPicture() },
    );
    const start = performance.now();
    expect(await detector.detect(bgr)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1000);
    // ONNX Runtime's Linux build reports usage to Microsoft unless this is set when it loads.
    expect(process.env.ORT_DISABLE_TELEMETRY).toBe('1');
    await detector.close();
  });

  it('looks at a picture at most twice a second, and reports who comes and goes', async () => {
    const looked: number[] = [];
    let person = true;
    const detector = {
      detect: (bgr: Uint8Array) => {
        looked.push(bgr.length);
        return Promise.resolve(person ? [{ score: 0.9, x: 0, y: 0, width: 1, height: 1 }] : []);
      },
    } as unknown as PersonDetector;
    const changes: [boolean, number][] = [];
    const watch = new PersonWatch({
      detector,
      goneAfterMs: 50,
      onChange: (present, score) => changes.push([present, score]),
    });
    const jpeg = testPicture('1280x720');
    watch.push(jpeg, 0);
    await expect.poll(() => changes.length, { timeout: 5000 }).toBe(1);
    watch.push(jpeg, 100); // too soon: skipped
    watch.push(jpeg, 600);
    await expect.poll(() => looked.length, { timeout: 5000 }).toBe(2);
    expect(looked).toEqual([SIZE * SIZE * 3, SIZE * SIZE * 3]);
    person = false;
    watch.push(jpeg, 1200);
    await expect.poll(() => looked.length, { timeout: 5000 }).toBe(3);
    await expect
      .poll(() => changes, { timeout: 5000 })
      .toEqual([
        [true, 0.9],
        [false, 0.9],
      ]);
    watch.stop();
    expect(changes).toHaveLength(2); // already gone
  });

  it('says the person left 10 s after the last sighting, also with options given as undefined', async () => {
    // The controller and the agent pass their own options through, undefined when not set.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      const detector = {
        detect: () => Promise.resolve([{ score: 0.7, x: 0, y: 0, width: 1, height: 1 }]),
      } as unknown as PersonDetector;
      const changes: boolean[] = [];
      const watch = new PersonWatch({
        detector,
        goneAfterMs: undefined,
        intervalMs: undefined,
        onChange: (present) => changes.push(present),
      });
      watch.push(testPicture());
      await expect.poll(() => changes, { timeout: 5000 }).toEqual([true]);
      vi.advanceTimersByTime(9_000);
      expect(changes).toEqual([true]);
      vi.advanceTimersByTime(2_000);
      expect(changes).toEqual([true, false]);
      watch.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says the person left when watching stops', async () => {
    const detector = {
      detect: () => Promise.resolve([{ score: 0.7, x: 0, y: 0, width: 1, height: 1 }]),
    } as unknown as PersonDetector;
    const changes: boolean[] = [];
    const watch = new PersonWatch({ detector, onChange: (present) => changes.push(present) });
    watch.push(testPicture(), 0);
    await expect.poll(() => changes, { timeout: 5000 }).toEqual([true]);
    watch.stop();
    expect(changes).toEqual([true, false]);
  });
});
