import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { drawTestPattern } from '../src/draw.ts';

const pattern = {
  kind: 'camera' as const,
  width: 1280,
  height: 800,
  quality: 70,
  label: 'sim-1',
  seed: 1,
};

describe('drawing the test pattern', () => {
  it('leaves the rest of the process running meanwhile', async () => {
    let turns = 0;
    let done = false;
    const turn = () => {
      turns += 1;
      if (!done) setImmediate(turn);
    };
    setImmediate(turn);
    const picture = await drawTestPattern(pattern);
    done = true;
    expect(turns).toBeGreaterThan(10);
    const img = jpeg.decode(picture, { useTArray: true });
    expect([img.width, img.height]).toEqual([1280, 800]);
  });

  it('gives each caller its own picture', async () => {
    const widths = [160, 320, 240];
    const pictures = await Promise.all(
      widths.map((width) => drawTestPattern({ ...pattern, width, height: 100 })),
    );
    expect(pictures.map((p) => jpeg.decode(p, { useTArray: true }).width)).toEqual(widths);
  });

  it('says so if it cannot, and carries on', async () => {
    await expect(drawTestPattern({ ...pattern, width: -1 })).rejects.toThrow();
    expect((await drawTestPattern({ ...pattern, width: 160, height: 100 })).length).toBeGreaterThan(
      0,
    );
  });
});
