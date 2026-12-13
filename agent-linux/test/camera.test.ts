// The cameras, with ffmpeg's test picture instead of a camera and a software encoder instead of
// the tablet's graphics chip.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isKeyframe } from '@panelkeeper/agent-core';
import { SharedCamera, snapshot, stream } from '../src/camera.ts';
import { findEncoder, vaapi, works, type Encoder } from '../src/encoder.ts';

const software: Encoder = {
  device: [],
  filter: 'format=yuv420p',
  codec: ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency'],
};
const picture = ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15', '-q:v', '3'];
const broken = ['-f', 'lavfi', '-i', 'nosuchsource'];
/** Black with a white band along the top, to tell which way a picture was turned. */
const bandOnTop = [
  ...['-re', '-f', 'lavfi', '-i'],
  'color=black:size=640x360:rate=15,drawbox=x=0:y=0:w=640:h=60:color=white:t=fill',
  ...['-q:v', '3'],
];

const widthOf = (jpeg: Buffer) => {
  for (let at = 2; ; at += 2 + jpeg.readUInt16BE(at + 2))
    if (jpeg[at + 1] === 0xc0) return jpeg.readUInt16BE(at + 7);
};
/** Which side of a JPEG is brightest: the grey in the middle of each edge, decoded by ffmpeg. */
const brightSide = (jpeg: Buffer): string => {
  const w = widthOf(jpeg);
  const gray = execFileSync(
    'ffmpeg',
    [
      ...['-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0'],
      ...['-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
    ],
    { input: jpeg },
  );
  const h = gray.length / w;
  const at = (x: number, y: number) => gray[Math.floor(y) * w + Math.floor(x)]!;
  const sides = {
    top: at(w / 2, 5),
    bottom: at(w / 2, h - 6),
    left: at(5, h / 2),
    right: at(w - 6, h / 2),
  };
  return Object.entries(sides).sort((a, b) => b[1] - a[1])[0]![0];
};
const until = async (what: string, fn: () => boolean) => {
  await expect.poll(fn, { timeout: 8000, message: what }).toBe(true);
};

let root: string;
/** Reads this, or else that. */
const camera = (...inputs: string[][]) => new SharedCamera('cam', inputs, () => undefined);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pk-cam-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('a camera', () => {
  it('serves video, pictures and a snapshot at once, and is opened once', async () => {
    const starts: string[] = [];
    const cam = new SharedCamera('cam', [picture], (line) => starts.push(line));
    const ended: string[] = [];
    const video: Buffer[] = [];
    const jpegs: Buffer[] = [];
    const base = { fps: 15, maxWidth: 1280, quality: 70 };
    const stopVideo = stream(
      cam,
      { ...base, codec: 'h264' },
      software,
      (d) => video.push(d),
      (why) => ended.push(why),
    );
    await until('video', () => video.length > 3);
    const stopJpegs = stream(
      cam,
      { ...base, codec: 'jpeg', maxWidth: 320, fps: 5 },
      null,
      (d) => jpegs.push(d),
      (why) => ended.push(why),
    );
    expect(widthOf(await snapshot(cam, 200, 80))).toBe(200);
    await until('pictures', () => jpegs.length > 3);
    expect(widthOf(jpegs[0]!)).toBe(320);
    stopJpegs();
    const count = video.length;
    await until('more video', () => video.length > count + 5);
    expect(isKeyframe(video[0]!)).toBe(true);
    expect(video.slice(1, 5).some(isKeyframe)).toBe(false);
    await until('another keyframe', () => video.filter(isKeyframe).length > 1);
    expect(cam.isOpen).toBe(true);
    stopVideo();
    expect(cam.isOpen).toBe(false);
    expect(ended).toEqual([]);
    await cam.released;
    expect(starts).toEqual(['camera cam opened', 'camera cam closed']);
  }, 30_000);

  it('is let go of before it is opened again', async () => {
    const lines: string[] = [];
    const cam = new SharedCamera('cam', [picture], (line) => lines.push(line));
    for (let i = 0; i < 3; i++) await snapshot(cam, 100, 50);
    await cam.released;
    expect(lines).toEqual(Array(3).fill(['camera cam opened', 'camera cam closed']).flat());
  }, 30_000);

  it('turns pictures and video clockwise', async () => {
    const cam = camera(bandOnTop);
    expect(brightSide(await snapshot(cam, 1280, 80))).toBe('top');
    const turned = await snapshot(cam, 1280, 80, 90);
    expect(widthOf(turned)).toBe(360);
    expect(brightSide(turned)).toBe('right');
    expect(brightSide(await snapshot(cam, 1280, 80, 180))).toBe('bottom');
    expect(brightSide(await snapshot(cam, 1280, 80, 270))).toBe('left');
    // maxWidth is the width of the turned picture.
    expect(widthOf(await snapshot(cam, 180, 80, 270))).toBe(180);

    const jpegs: Buffer[] = [];
    const stop = stream(
      cam,
      { codec: 'jpeg', fps: 5, maxWidth: 1280, quality: 70, rotation: 90 },
      null,
      (d) => jpegs.push(d),
      () => undefined,
    );
    await until('pictures', () => jpegs.length > 0);
    stop();
    expect(brightSide(jpegs[0]!)).toBe('right');
  }, 30_000);

  it('is read another way if the first one fails', async () => {
    expect(widthOf(await snapshot(camera(broken, picture), 1280, 50))).toBe(640);
  }, 20_000);

  it('tells its viewers if it fails', async () => {
    const cam = camera(broken);
    await expect(snapshot(cam, 100, 50)).rejects.toThrow(/nosuchsource/);
    const why = await new Promise<string>((resolve) =>
      stream(
        cam,
        { codec: 'jpeg', fps: 5, maxWidth: 100, quality: 50 },
        null,
        () => undefined,
        resolve,
      ),
    );
    expect(why).toMatch(/nosuchsource/);
    expect(cam.isOpen).toBe(false);
  }, 20_000);

  it('tells its viewer if the encoder fails, and closes', async () => {
    const cam = camera(picture);
    const bad = { ...software, codec: ['-c:v', 'no_such_codec'] };
    const why = await new Promise<string>((resolve) =>
      stream(
        cam,
        { codec: 'h264', fps: 5, maxWidth: 100, quality: 50 },
        bad,
        () => undefined,
        resolve,
      ),
    );
    expect(why).toMatch(/no_such_codec/);
    expect(cam.isOpen).toBe(false);
  }, 20_000);
});

describe('the hardware encoder', () => {
  it('is only used if it works', async () => {
    expect(await works(software)).toBeNull();
    expect(await works({ ...software, codec: ['-c:v', 'no_such_codec'] })).toMatch(/no_such_codec/);
  }, 20_000);

  it('is looked for on the graphics devices', async () => {
    expect(await findEncoder(root)).toEqual({ encoder: null, why: 'no graphics device' });
    mkdirSync(join(root, 'dri'));
    for (const f of ['card0', 'renderD128', 'renderD129']) writeFileSync(join(root, 'dri', f), '');
    const tried: string[] = [];
    const second = vaapi(join(root, 'dri', 'renderD129'));
    const found = await findEncoder(root, (e) => {
      tried.push(e.device.at(-1)!);
      return Promise.resolve(e.device.at(-1) === second.device.at(-1) ? null : 'no driver');
    });
    expect(found).toEqual({ encoder: second });
    expect(tried).toHaveLength(2);
    expect(await findEncoder(root, () => Promise.resolve('no driver'))).toEqual({
      encoder: null,
      why: 'no driver',
    });
  });
});
