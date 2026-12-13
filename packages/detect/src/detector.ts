import { readFile } from 'node:fs/promises';
import type { InferenceSession } from 'onnxruntime-node';

/**
 * ONNX Runtime's Linux build sends usage data to Microsoft (mobile.events.data.microsoft.com)
 * unless this is set when it loads, so it is loaded only after.
 */
async function onnxRuntime() {
  process.env.ORT_DISABLE_TELEMETRY = '1';
  return (await import('onnxruntime-node')).default;
}

/** The model's input is a square picture this size: YOLOX-nano, trained on COCO (Apache-2.0). */
export const SIZE = 416;
const STRIDES = [8, 16, 32];
/** Each row: centre x, centre y, width, height, objectness, then 80 class scores; person first. */
const ROW = 85;

/**
 * What ffmpeg makes of a camera picture for the model: fitted into the square at its top left,
 * the rest the grey YOLOX was trained with, as BGR bytes. Run it with `-f rawvideo`.
 */
export const INPUT_FILTER = `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease,pad=${SIZE}:${SIZE}:0:0:color=0x727272,format=bgr24`;

/** Where a person is, in the model's square, and how sure it is (0–1). */
export interface Person {
  score: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** BGR bytes, row by row (what `INPUT_FILTER` gives), as the model's planar float input. */
export function toInput(bgr: Uint8Array): Float32Array {
  const plane = SIZE * SIZE;
  if (bgr.length !== plane * 3) throw new Error(`expected ${plane * 3} bytes, got ${bgr.length}`);
  const out = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i++) {
    out[i] = bgr[i * 3]!;
    out[plane + i] = bgr[i * 3 + 1]!;
    out[2 * plane + i] = bgr[i * 3 + 2]!;
  }
  return out;
}

/**
 * The people in the model's output, at least `minScore` sure, overlaps removed. The output is
 * per grid cell, for three grid sizes, as the YOLOX ONNX export leaves it.
 */
export function findPeople(output: Float32Array, minScore = 0.5): Person[] {
  const found: Person[] = [];
  let row = 0;
  for (const stride of STRIDES) {
    const cells = SIZE / stride;
    for (let gy = 0; gy < cells; gy++) {
      for (let gx = 0; gx < cells; gx++, row++) {
        const at = row * ROW;
        const score = output[at + 4]! * output[at + 5]!;
        if (score < minScore) continue;
        const width = Math.exp(output[at + 2]!) * stride;
        const height = Math.exp(output[at + 3]!) * stride;
        const x = (output[at]! + gx) * stride - width / 2;
        const y = (output[at + 1]! + gy) * stride - height / 2;
        found.push({ score, x, y, width, height });
      }
    }
  }
  if (row * ROW !== output.length) throw new Error(`unexpected model output (${output.length})`);
  found.sort((a, b) => b.score - a.score);
  const kept: Person[] = [];
  for (const p of found) if (kept.every((k) => overlap(k, p) < 0.45)) kept.push(p);
  return kept;
}

/** Intersection over union. */
function overlap(a: Person, b: Person): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const both = w * h;
  return both / (a.width * a.height + b.width * b.height - both);
}

export class PersonDetector {
  private readonly session: InferenceSession;
  private readonly ort: Awaited<ReturnType<typeof onnxRuntime>>;

  private constructor(ort: Awaited<ReturnType<typeof onnxRuntime>>, session: InferenceSession) {
    this.ort = ort;
    this.session = session;
  }

  /**
   * Loads the model. One thread: a picture takes about 15 ms on a desktop and a few times that on
   * a tablet, and the panel shouldn't stutter while it looks.
   */
  static async load(model?: string | Uint8Array): Promise<PersonDetector> {
    const bytes =
      model instanceof Uint8Array
        ? model
        : await readFile(model ?? new URL('../model/yolox_nano.onnx', import.meta.url));
    const ort = await onnxRuntime();
    const session = await ort.InferenceSession.create(bytes, {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      executionMode: 'sequential',
    });
    return new PersonDetector(ort, session);
  }

  /** The people in a picture made with `INPUT_FILTER`. */
  async detect(bgr: Uint8Array, minScore?: number): Promise<Person[]> {
    const input = new this.ort.Tensor('float32', toInput(bgr), [1, 3, SIZE, SIZE]);
    const result = await this.session.run({ [this.session.inputNames[0]!]: input });
    const output = result[this.session.outputNames[0]!]!.data as Float32Array;
    return findPeople(output, minScore);
  }

  async close(): Promise<void> {
    await this.session.release();
  }
}
