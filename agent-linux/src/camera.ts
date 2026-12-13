import { spawn, type ChildProcess } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PictureSplitter } from '@panelkeeper/agent-core';
import type { Encoder } from './encoder.ts';
import { list, readAttr } from './sysfs.ts';

export interface Camera {
  id: string;
  label: string;
  device: string;
}

/**
 * Video capture devices from sysfs. Each UVC camera exposes several nodes; the capture one has
 * `index` 0. In a VM there are none, so the `camera` capability isn't reported.
 */
export async function findCameras(sys: string, dev: string): Promise<Camera[]> {
  const base = join(sys, 'class/video4linux');
  const found: { id: string; name: string; side: Side | null }[] = [];
  for (const node of await list(base)) {
    if (!node.startsWith('video')) continue;
    const index = await readAttr(base, node, 'index');
    if (index !== null && index !== '0') continue;
    const name = (await readAttr(base, node, 'name')) ?? node;
    found.push({ id: node, name, side: (await placedOn(base, node)) ?? sideInName(name) });
  }
  // A tablet with a rear camera and one that doesn't say: that one faces the user.
  const unknown = found.filter((c) => !c.side);
  if (unknown.length === 1 && found.some((c) => c.side === 'back')) unknown[0]!.side = 'front';

  const seen = new Map<string, number>();
  return found.map(({ id, name, side }) => {
    const label = side ? `${side === 'back' ? 'Rear' : 'Front'} camera` : tidy(name);
    const n = (seen.get(label) ?? 0) + 1;
    seen.set(label, n);
    return { id, label: n > 1 ? `${label} ${n}` : label, device: join(dev, id) };
  });
}

type Side = 'front' | 'back';

/** Where the firmware (ACPI) says a USB camera sits: `physical_location` of its USB device. */
async function placedOn(base: string, node: string): Promise<Side | null> {
  try {
    const usb = dirname(await realpath(join(base, node, 'device')));
    const panel = await readAttr(usb, 'physical_location/panel');
    return panel === 'front' || panel === 'back' ? panel : null;
  } catch {
    return null;
  }
}

function sideInName(name: string): Side | null {
  if (/\b(rear|back|world)\b/i.test(name)) return 'back';
  if (/\b(front|user)\b/i.test(name)) return 'front';
  return null;
}

/**
 * UVC cameras are often named "<model>: <model>", which V4L2 cuts at 31 characters:
 * "Integrated_Webcam_8M: Rear Inte". The part before the colon, with spaces, reads better.
 */
function tidy(name: string): string {
  return name.split(':')[0]!.replace(/_/g, ' ').trim() || name;
}

/** ffmpeg's MJPEG `-q:v` runs 2 (best) to 31 (worst). */
export function ffmpegQuality(quality: number): number {
  return Math.round(31 - (Math.max(1, Math.min(100, quality)) / 100) * 29);
}

/**
 * Splits a byte stream of concatenated JPEGs (ffmpeg `-f mjpeg`) into whole images, using the
 * SOI (FFD8) and EOI (FFD9) markers.
 */
export class JpegSplitter {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Buffer[] = [];
    for (;;) {
      const start = this.buf.indexOf(SOI);
      if (start < 0) {
        // Keep a trailing 0xFF: it may be the first half of the next image's SOI marker.
        this.buf = this.buf.at(-1) === 0xff ? this.buf.subarray(-1) : Buffer.alloc(0);
        break;
      }
      const end = this.buf.indexOf(EOI, start + 2);
      if (end < 0) {
        this.buf = this.buf.subarray(start);
        break;
      }
      out.push(Buffer.from(this.buf.subarray(start, end + 2)));
      this.buf = this.buf.subarray(end + 2);
    }
    if (this.buf.length > 8 * 1024 * 1024) this.buf = Buffer.alloc(0); // garbage; resync
    return out;
  }
}
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

/** ffmpeg's arguments for reading a camera: its own JPEGs, or else whatever else it makes. */
export function cameraInputs(device: string): string[][] {
  const size = ['-video_size', '1280x720', '-framerate', '15', '-i', device];
  return [
    ['-f', 'v4l2', '-input_format', 'mjpeg', ...size, '-c:v', 'copy'],
    ['-f', 'v4l2', ...size, '-c:v', 'mjpeg', '-q:v', '3'],
  ];
}

const QUIET = ['-hide_banner', '-loglevel', 'error'];
const NO_PICTURE_MS = 10_000;
const KILL_MS = 2_000;
/** About ten pictures. */
const MAX_BACKLOG_BYTES = 1024 * 1024;

interface Viewer {
  onPicture: (jpeg: Buffer) => void;
  onEnd: (why: string) => void;
}

/**
 * A camera, which only one process can have open. One ffmpeg reads it while anybody watches, and
 * everybody gets its pictures; each viewer turns them into what it wants.
 */
export class SharedCamera {
  /** When the camera is free again. */
  released: Promise<void> = Promise.resolve();
  /** The camera's id, as in `hello.cameras`. */
  readonly name: string;
  private readonly inputs: string[][];
  private readonly log: (line: string) => void;
  private readonly viewers = new Set<Viewer>();
  private close: (() => void) | null = null;

  constructor(name: string, inputs: string[][], log: (line: string) => void) {
    this.name = name;
    this.inputs = inputs;
    this.log = log;
  }

  get isOpen(): boolean {
    return this.close !== null;
  }

  /** Returns a function that stops watching. */
  watch(onPicture: Viewer['onPicture'], onEnd: Viewer['onEnd']): () => void {
    const viewer = { onPicture, onEnd };
    this.viewers.add(viewer);
    if (!this.close) this.open();
    return () => {
      this.viewers.delete(viewer);
      if (!this.viewers.size) this.close?.();
    };
  }

  private open(): void {
    let closed = false;
    let child: ChildProcess | null = null;
    const close = () => {
      closed = true;
      this.close = null;
      if (child) end(child);
    };
    this.close = close;
    this.released = this.released.then(async () => {
      let why = '';
      let isWorking = false;
      for (const input of this.inputs) {
        if (closed || isWorking) break;
        why = await read(
          input,
          (p) => (child = p),
          (jpeg) => {
            if (closed) return;
            if (!isWorking) this.log(`camera ${this.name} opened`);
            isWorking = true;
            for (const v of [...this.viewers]) v.onPicture(jpeg);
          },
        );
      }
      if (isWorking) this.log(`camera ${this.name} closed`);
      if (closed) return;
      close();
      const left = [...this.viewers];
      this.viewers.clear();
      for (const v of left) v.onEnd(`camera: ${why}`);
    });
  }
}

/** Reads pictures until ffmpeg ends, and returns why it did. */
function read(
  input: string[],
  onStart: (p: ChildProcess) => void,
  onPicture: (jpeg: Buffer) => void,
): Promise<string> {
  return new Promise((resolve) => {
    const out = ['-f', 'mjpeg', '-flush_packets', '1', 'pipe:1'];
    const p = spawn('ffmpeg', ['-nostdin', ...QUIET, ...input, ...out]);
    onStart(p);
    const splitter = new JpegSplitter();
    let why = '';
    const timer = setTimeout(() => {
      why = 'it sends no pictures';
      p.kill('SIGKILL');
    }, NO_PICTURE_MS);
    p.stdout.on('data', (c: Buffer) => {
      for (const jpeg of splitter.push(c)) {
        timer.refresh();
        onPicture(jpeg);
      }
    });
    const errors = lastErrors(p);
    const done = (reason: string) => {
      clearTimeout(timer);
      resolve(why || reason);
    };
    p.on('error', (err) => done(err.message));
    p.on('close', (code) => done(errors() || `ffmpeg exited ${code}`));
  });
}

/** One picture from the camera, turned `rotation` degrees clockwise. */
export async function snapshot(
  cam: SharedCamera,
  maxWidth: number,
  quality: number,
  rotation = 0,
): Promise<Buffer> {
  const jpeg = await new Promise<Buffer>((resolve, reject) => {
    const leave = cam.watch(
      (picture) => {
        leave();
        resolve(picture);
      },
      (why) => reject(new Error(why)),
    );
  });
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', [
      ...QUIET,
      ...['-f', 'mjpeg', '-i', 'pipe:0'],
      ...toJpeg(maxWidth, quality, rotation),
    ]);
    const chunks: Buffer[] = [];
    const errors = lastErrors(p);
    const timer = setTimeout(() => p.kill('SIGKILL'), 10_000);
    p.stdout.on('data', (c: Buffer) => chunks.push(c));
    p.stdin.on('error', () => undefined); // `close` follows
    p.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(`camera picture: ${errors() || `ffmpeg exited ${code}`}`));
    });
    p.stdin.end(jpeg);
  });
}

/**
 * Streams JPEGs, or H.264 if there is an encoder, turned `rotation` degrees clockwise, until the
 * returned function is called.
 */
export function stream(
  cam: SharedCamera,
  opts: {
    codec: 'jpeg' | 'h264';
    fps: number;
    maxWidth: number;
    quality: number;
    rotation?: number;
  },
  encoder: Encoder | null,
  onFrame: (data: Buffer, capturedAt: number) => void,
  onEnd: (why: string) => void,
): () => void {
  const { codec, fps, maxWidth, quality, rotation = 0 } = opts;
  if (codec === 'h264' && !encoder) throw new Error('no video encoder');
  const splitter = codec === 'h264' ? new PictureSplitter() : new JpegSplitter();
  const p = spawn('ffmpeg', [
    ...[...QUIET, ...(encoder?.device ?? [])],
    ...['-framerate', String(fps), ...FROM_PIPE],
    ...(codec === 'h264'
      ? toH264(encoder!, maxWidth, fps, rotation)
      : toJpeg(maxWidth, quality, rotation)),
  ]);
  let stopped = false;
  const stop = () => {
    stopped = true;
    leave();
    end(p);
  };
  const fail = (why: string) => {
    if (stopped) return;
    stop();
    onEnd(why);
  };
  const errors = lastErrors(p);
  p.stdin.on('error', () => undefined); // `close` follows
  p.stdout.on('data', (c: Buffer) => {
    if (stopped) return;
    for (const data of splitter.push(c)) onFrame(data, Date.now());
  });
  p.on('error', (err) => fail(`video: ${err.message}`));
  p.on('close', (code) => fail(`video: ${errors() || `ffmpeg exited ${code}`}`));

  const interval = 1000 / fps;
  let nextAt = 0;
  const leave = cam.watch((jpeg) => {
    const now = Date.now();
    // Some come a little early; that mustn't cost the next one.
    if (now < nextAt - interval / 4 || p.stdin.writableLength > MAX_BACKLOG_BYTES) return;
    nextAt = Math.max(nextAt, now - interval) + interval;
    p.stdin.write(jpeg);
  }, fail);
  return stop;
}

// Ubuntu's ffmpeg gives all pictures from a pipe the same time, which is an error for JPEGs.
const EVENLY_SPACED = 'setpts=N/FR/TB';

const FROM_PIPE = [
  ...['-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0'],
  ...['-f', 'mjpeg', '-i', 'pipe:0', '-fps_mode', 'passthrough'],
];

/**
 * ffmpeg filters that turn a picture `degrees` clockwise, ahead of the others, so that `maxWidth`
 * is the width of the turned picture (`04-agent-linux.md` Decision 27).
 */
export function turn(degrees: number): string {
  if (degrees === 90) return 'transpose=clock,';
  if (degrees === 180) return 'hflip,vflip,';
  if (degrees === 270) return 'transpose=cclock,';
  return '';
}

function toJpeg(maxWidth: number, quality: number, rotation: number): string[] {
  return [
    ...[
      '-vf',
      `${turn(rotation)}scale='min(${maxWidth},iw)':-2,${EVENLY_SPACED}`,
      '-q:v',
      String(ffmpegQuality(quality)),
    ],
    ...['-f', 'mjpeg', '-flush_packets', '1', 'pipe:1'],
  ];
}

/**
 * As protocol §6 wants it. With a keyframe every second, there is one every two even if the
 * camera makes only half the pictures we ask for, which some do in the dark.
 */
function toH264(encoder: Encoder, maxWidth: number, fps: number, rotation: number): string[] {
  const scale = `${turn(rotation)}scale='trunc(min(${maxWidth},iw)/2)*2':-2:out_range=tv`;
  return [
    ...['-vf', `${scale},${EVENLY_SPACED},${encoder.filter}`, ...encoder.codec, '-bf', '0'],
    ...[
      '-g',
      String(fps),
      '-bsf:v',
      'h264_metadata=aud=insert',
      '-f',
      'h264',
      '-flush_packets',
      '1',
      'pipe:1',
    ],
  ];
}

/** The end of what a process says went wrong. */
function lastErrors(p: ChildProcess): () => string {
  let text = '';
  p.stderr?.on('data', (c: Buffer) => (text = (text + c.toString()).slice(-500)));
  return () => text.trim();
}

function end(p: ChildProcess): void {
  p.kill('SIGTERM');
  const timer = setTimeout(() => p.kill('SIGKILL'), KILL_MS);
  timer.unref();
  p.on('close', () => clearTimeout(timer));
}
