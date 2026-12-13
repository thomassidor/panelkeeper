// Checks person detection with this machine's ffmpeg and ONNX Runtime: CI runs it inside the
// controller image, whose ffmpeg is older than a developer's. It shows ffmpeg's test picture,
// which has nobody in it, and says how long a look takes.
import { execFileSync } from 'node:child_process';
import { PersonDetector, PersonWatch } from '@panelkeeper/detect';

const jpeg = execFileSync('ffmpeg', [
  ...['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720'],
  ...['-frames:v', '1', '-f', 'mjpeg', 'pipe:1'],
]);
const real = await PersonDetector.load();
let looks = 0;
let took = 0;
let failed = '';
const detector = {
  detect: async (bgr: Uint8Array) => {
    const start = performance.now();
    const people = await real.detect(bgr);
    took += performance.now() - start;
    looks++;
    if (people.length) failed = `saw ${people.length} people in the test picture`;
    return people;
  },
} as unknown as PersonDetector;
const watch = new PersonWatch({ detector, onChange: () => {}, log: (m) => (failed = m) });
for (let i = 0; i < 5 && !failed; i++) {
  watch.push(jpeg, i * 1000);
  const deadline = Date.now() + 10_000;
  while (looks <= i && !failed && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 20));
  if (looks <= i && !failed) failed = 'a picture was never looked at';
}
watch.stop();
await real.close();
if (failed) {
  console.error(`check-detect: ${failed}`);
  process.exit(1);
}
console.log(`check-detect: ok, ${looks} pictures, ${(took / looks).toFixed(0)} ms per look`);
