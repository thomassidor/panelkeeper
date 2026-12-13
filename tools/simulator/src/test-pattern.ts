import jpeg from 'jpeg-js';

// 3×5 bitmap font: each glyph is 5 rows of 3 bits (MSB = left pixel).
// prettier-ignore
const FONT: Record<string, number[]> = {
  '0': [7, 5, 5, 5, 7], '1': [2, 6, 2, 2, 7], '2': [7, 1, 7, 4, 7], '3': [7, 1, 7, 1, 7],
  '4': [5, 5, 7, 1, 1], '5': [7, 4, 7, 1, 7], '6': [7, 4, 7, 5, 7], '7': [7, 1, 1, 1, 1],
  '8': [7, 5, 7, 5, 7], '9': [7, 5, 7, 1, 7], ':': [0, 2, 0, 2, 0], '-': [0, 0, 7, 0, 0],
  '.': [0, 0, 0, 0, 2], ' ': [0, 0, 0, 0, 0], '%': [5, 1, 2, 4, 5], '/': [1, 1, 2, 4, 4],
  A: [2, 5, 7, 5, 5], B: [6, 5, 6, 5, 6], C: [3, 4, 4, 4, 3], D: [6, 5, 5, 5, 6],
  E: [7, 4, 6, 4, 7], F: [7, 4, 6, 4, 4], G: [3, 4, 5, 5, 3], H: [5, 5, 7, 5, 5],
  I: [7, 2, 2, 2, 7], J: [1, 1, 1, 5, 2], K: [5, 5, 6, 5, 5], L: [4, 4, 4, 4, 7],
  M: [5, 7, 7, 5, 5], N: [6, 5, 5, 5, 5], O: [2, 5, 5, 5, 2], P: [6, 5, 6, 4, 4],
  Q: [2, 5, 5, 6, 3], R: [6, 5, 6, 5, 5], S: [3, 4, 2, 1, 6], T: [7, 2, 2, 2, 2],
  U: [5, 5, 5, 5, 7], V: [5, 5, 5, 5, 2], W: [5, 5, 7, 7, 5], X: [5, 5, 2, 5, 5],
  Y: [5, 5, 2, 2, 2], Z: [7, 1, 2, 4, 7],
};

type Rgb = readonly [number, number, number];

// prettier-ignore
const BARS: Rgb[] = [
  [192, 192, 192], [192, 192, 0], [0, 192, 192], [0, 192, 0],
  [192, 0, 192], [192, 0, 0], [0, 0, 192],
];

class Canvas {
  readonly data: Buffer;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = Buffer.alloc(width * height * 4, 255);
  }

  rect(x0: number, y0: number, w: number, h: number, [r, g, b]: Rgb): void {
    const x1 = Math.min(this.width, Math.max(0, x0 + w));
    const y1 = Math.min(this.height, Math.max(0, y0 + h));
    for (let y = Math.max(0, y0); y < y1; y++) {
      for (let x = Math.max(0, x0); x < x1; x++) {
        const i = (y * this.width + x) * 4;
        this.data[i] = r;
        this.data[i + 1] = g;
        this.data[i + 2] = b;
      }
    }
  }

  /** Draws text with the 3×5 font, `scale` pixels per font pixel. Returns the width drawn. */
  text(str: string, x: number, y: number, scale: number, color: Rgb): number {
    let cx = x;
    for (const ch of str.toUpperCase()) {
      const glyph = FONT[ch] ?? FONT[' ']!;
      glyph.forEach((row, ry) => {
        for (let rx = 0; rx < 3; rx++) {
          if (row & (4 >> rx)) this.rect(cx + rx * scale, y + ry * scale, scale, scale, color);
        }
      });
      cx += 4 * scale;
    }
    return cx - x;
  }

  /** Multiplies every pixel by `factor` (0–1) to show the simulated brightness. */
  dim(factor: number): void {
    if (factor >= 1) return;
    for (let i = 0; i < this.data.length; i += 4) {
      this.data[i] = Math.round(this.data[i]! * factor);
      this.data[i + 1] = Math.round(this.data[i + 1]! * factor);
      this.data[i + 2] = Math.round(this.data[i + 2]! * factor);
    }
  }
}

export interface PatternOptions {
  kind: 'screen' | 'camera';
  width: number;
  height: number;
  quality: number;
  /** Shown on the frame so viewers can tell devices apart. */
  label: string;
  /** Second line of text, e.g. the kiosk URL. */
  detail?: string;
  /** 0–100; the screen image is dimmed accordingly. `null` = full. */
  brightness?: number | null;
  /** `false` renders a black screen. */
  screenOn?: boolean | null;
  /** Hue seed so each device has its own background tint. */
  seed: number;
  now?: Date;
}

/** Fits `maxWidth` while keeping the aspect ratio of `width`×`height`. */
export function fitWidth(width: number, height: number, maxWidth?: number) {
  if (!maxWidth || maxWidth >= width) return { width, height };
  return { width: maxWidth, height: Math.max(1, Math.round((height * maxWidth) / width)) };
}

/** Renders a test-pattern JPEG: color bars, a moving bar, the device label and the time. */
export function renderTestPattern(opts: PatternOptions): Buffer {
  const { width, height } = opts;
  const c = new Canvas(width, height);
  const now = opts.now ?? new Date();

  if (opts.kind === 'screen' && opts.screenOn === false) {
    c.rect(0, 0, width, height, [0, 0, 0]);
    return jpeg.encode({ data: c.data, width, height }, opts.quality).data;
  }

  const hue = (opts.seed * 47) % 360;
  const tint = hslToRgb(hue, 0.35, opts.kind === 'screen' ? 0.25 : 0.15);
  c.rect(0, 0, width, height, tint);

  if (opts.kind === 'screen') {
    const barH = Math.round(height / 4);
    const barW = Math.ceil(width / BARS.length);
    BARS.forEach((color, i) => c.rect(i * barW, 0, barW, barH, color));
  } else {
    // Camera: a checkerboard "scene".
    const cell = Math.max(8, Math.round(width / 16));
    for (let y = 0; y < height; y += cell) {
      for (let x = 0; x < width; x += cell) {
        if (((x + y) / cell) % 2 === 0) c.rect(x, y, cell, cell, [60, 60, 60]);
      }
    }
  }

  // Moving bar: one sweep every 4 s, so you can see a stream is live.
  const pos = ((now.getTime() % 4000) / 4000) * width;
  c.rect(
    Math.round(pos),
    Math.round(height / 4),
    Math.max(2, Math.round(width / 100)),
    height,
    [255, 255, 255],
  );

  const scale = Math.max(2, Math.floor(width / 120));
  const time = `${now.toISOString().slice(11, 19)} UTC`;
  const header = `${opts.kind === 'camera' ? 'CAM ' : ''}${opts.label}`;
  c.text(header, scale * 4, Math.round(height * 0.35), scale * 2, [255, 255, 255]);
  c.text(time, scale * 4, Math.round(height * 0.35) + scale * 14, scale * 2, [255, 220, 0]);
  if (opts.detail) {
    c.text(
      opts.detail.slice(0, Math.floor(width / (scale * 4)) - 2),
      scale * 4,
      height - scale * 9,
      scale,
      [200, 200, 200],
    );
  }

  if (opts.kind === 'screen' && opts.brightness != null)
    c.dim(0.15 + 0.85 * (opts.brightness / 100));

  return jpeg.encode({ data: c.data, width, height }, opts.quality).data;
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}
