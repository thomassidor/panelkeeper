import { existsSync, readFileSync } from 'node:fs';
import jpeg from 'jpeg-js';

export interface PictureOptions {
  width: number;
  height: number;
  quality: number;
  /** `false` renders a black screen. */
  screenOn?: boolean | null;
}

/**
 * A still picture for a simulated screen, from a JPEG: scaled to each capture's size, black when
 * the screen is off. Unlike the test pattern it isn't dimmed with the brightness: a real tablet's
 * screenshot isn't either. Each size is encoded once.
 */
export class ScreenPicture {
  private readonly src: { width: number; height: number; data: Uint8Array };
  private readonly cache = new Map<string, Buffer>();

  constructor(jpegBytes: Buffer) {
    this.src = jpeg.decode(jpegBytes, { useTArray: true, formatAsRGBA: true });
  }

  render(opts: PictureOptions): Buffer {
    const factor = opts.screenOn === false ? 0 : 1;
    const key = `${opts.width}x${opts.height}q${opts.quality}f${factor}`;
    let out = this.cache.get(key);
    if (!out) {
      if (this.cache.size >= 32) this.cache.clear();
      out = this.encode(opts.width, opts.height, opts.quality, factor);
      this.cache.set(key, out);
    }
    return out;
  }

  /** Box-filter scaling: each output pixel is the mean of the source pixels it covers. */
  private encode(width: number, height: number, quality: number, factor: number): Buffer {
    const { width: sw, height: sh, data: s } = this.src;
    const data = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      const y0 = Math.floor((y * sh) / height);
      const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / height));
      for (let x = 0; x < width; x++) {
        const x0 = Math.floor((x * sw) / width);
        const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / width));
        let r = 0;
        let g = 0;
        let b = 0;
        for (let yy = y0; yy < y1; yy++) {
          for (let xx = x0; xx < x1; xx++) {
            const i = (yy * sw + xx) * 4;
            r += s[i]!;
            g += s[i + 1]!;
            b += s[i + 2]!;
          }
        }
        const n = (y1 - y0) * (x1 - x0);
        const o = (y * width + x) * 4;
        data[o] = Math.round((r / n) * factor);
        data[o + 1] = Math.round((g / n) * factor);
        data[o + 2] = Math.round((b / n) * factor);
        data[o + 3] = 255;
      }
    }
    return jpeg.encode({ data, width, height }, quality).data;
  }
}

/**
 * The dashboard picture `pnpm demo` shows on a panel with this name (Kitchen, Hallway, Office,
 * Bedroom), from `tools/simulator/screens/`; other names get the test pattern.
 */
export function demoPicture(name: string): Buffer | undefined {
  const file = new URL(`../screens/${name.toLowerCase()}.jpg`, import.meta.url);
  return existsSync(file) ? readFileSync(file) : undefined;
}
