// node --conditions=panelkeeper-source controller/scripts/check-video.ts
//
// Checks that this machine's ffmpeg encodes live video as it should: frames get the time they
// arrived at. CI runs it in the controller's image, whose ffmpeg isn't the one the tests use.
import { execFileSync, spawn } from 'node:child_process';
import { ffmpegArgs } from '../src/video.ts';

const FRAMES = 20;
const GAP_MS = 200;

const jpeg = execFileSync('ffmpeg', [
  ...['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240', '-frames:v', '1'],
  ...['-f', 'mjpeg', 'pipe:1'],
]);
const p = spawn('ffmpeg', ffmpegArgs(['-f', 'framecrc', 'pipe:1']), {
  stdio: ['pipe', 'pipe', 'inherit'],
});
let out = '';
p.stdout.on('data', (d: Buffer) => (out += d.toString()));
const closed = new Promise((r) => p.on('close', r));
for (let i = 0; i < FRAMES; i++) {
  p.stdin.write(jpeg);
  await new Promise((r) => setTimeout(r, GAP_MS));
}
p.stdin.end();
await closed;

const [, num, den] = /^#tb 0: (\d+)\/(\d+)/m.exec(out) ?? [];
const times = [...out.matchAll(/^0, *\S+, *(\d+),/gm)].map(
  ([, pts]) => (Number(pts) * Number(num)) / Number(den),
);
console.log(`frame times: ${times.map((t) => t.toFixed(2)).join(' ')}`);
const took = times.at(-1)! - times[0]!;
const expected = ((times.length - 1) * GAP_MS) / 1000;
if (times.length < FRAMES - 3 || !(Math.abs(took - expected) < expected / 4)) {
  console.error(`expected about ${FRAMES} frames over ${expected} s`);
  process.exit(1);
}
