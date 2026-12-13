import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { demoPicture, ScreenPicture } from '../src/picture.ts';

/** A JPEG whose left half is white and right half black. */
function halves(width: number, height: number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = x < width / 2 ? 255 : 0;
      data.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  return jpeg.encode({ data, width, height }, 95).data;
}

function decode(buf: Buffer) {
  const img = jpeg.decode(buf, { useTArray: true });
  const at = (x: number, y: number) => img.data[(y * img.width + x) * 4]!;
  let sum = 0;
  for (let i = 0; i < img.data.length; i += 4) sum += img.data[i]!;
  return { width: img.width, height: img.height, at, mean: sum / (img.data.length / 4) };
}

describe('screen picture', () => {
  const picture = new ScreenPicture(halves(160, 100));
  const base = { width: 80, height: 50, quality: 80 };

  it('scales the picture to the size asked for', () => {
    const img = decode(picture.render(base));
    expect([img.width, img.height]).toEqual([80, 50]);
    expect(img.at(10, 25)).toBeGreaterThan(240);
    expect(img.at(70, 25)).toBeLessThan(15);
  });

  it('is black when the screen is off', () => {
    expect(decode(picture.render(base)).mean).toBeGreaterThan(100);
    expect(decode(picture.render({ ...base, screenOn: false })).mean).toBeLessThan(2);
  });

  it('encodes each size once', () => {
    expect(picture.render(base)).toBe(picture.render(base));
  });

  it('has a dashboard for the demo rooms, and none for other names', () => {
    for (const room of ['Kitchen', 'Hallway', 'Office', 'Bedroom']) {
      const jpg = demoPicture(room);
      expect(jpg && [jpg[0], jpg[1]]).toEqual([0xff, 0xd8]);
    }
    expect(demoPicture('Garage')).toBeUndefined();
  });
});
