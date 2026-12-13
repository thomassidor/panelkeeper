import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { fitWidth, renderTestPattern } from '../src/test-pattern.ts';

describe('test pattern', () => {
  it('fits maxWidth keeping the aspect ratio', () => {
    expect(fitWidth(1280, 800, 640)).toEqual({ width: 640, height: 400 });
    expect(fitWidth(1280, 800, 2000)).toEqual({ width: 1280, height: 800 });
    expect(fitWidth(1280, 800)).toEqual({ width: 1280, height: 800 });
  });

  it('renders a decodable JPEG of the requested size', () => {
    const buf = renderTestPattern({
      kind: 'camera',
      width: 200,
      height: 120,
      quality: 60,
      label: 'sim-1',
      seed: 1,
    });
    const img = jpeg.decode(buf, { useTArray: true });
    expect([img.width, img.height]).toEqual([200, 120]);
  });

  it('renders black when the screen is off and darker when dimmed', () => {
    const mean = (b: Buffer) => {
      const { data } = jpeg.decode(b, { useTArray: true });
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += data[i]! + data[i + 1]! + data[i + 2]!;
      return sum / (data.length / 4) / 3;
    };
    const base = {
      kind: 'screen' as const,
      width: 160,
      height: 100,
      quality: 80,
      label: 'x',
      seed: 2,
    };
    const now = new Date('2026-12-10T12:00:00Z');
    const full = mean(renderTestPattern({ ...base, brightness: 100, now }));
    const dim = mean(renderTestPattern({ ...base, brightness: 0, now }));
    const off = mean(renderTestPattern({ ...base, screenOn: false, now }));
    expect(dim).toBeLessThan(full * 0.5);
    expect(off).toBeLessThan(2);
  });
});
