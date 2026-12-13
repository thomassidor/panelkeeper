import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { list } from './sysfs.ts';

/** How ffmpeg makes H.264: options for the device, the last video filter, and the codec. */
export interface Encoder {
  device: string[];
  filter: string;
  codec: string[];
}

/** The graphics chip of a tablet with Intel (or AMD) graphics. */
export function vaapi(device: string): Encoder {
  return {
    device: ['-vaapi_device', device],
    filter: 'format=nv12,hwupload',
    codec: [
      ...['-c:v', 'h264_vaapi', '-profile:v', 'constrained_baseline', '-async_depth', '1'],
      ...['-b:v', '2M', '-maxrate', '2M'],
    ],
  };
}

/** Tries an encoder on a few pictures. Returns what is wrong with it, or null. */
export function works(encoder: Encoder): Promise<string | null> {
  const args = [
    ...['-nostdin', '-hide_banner', '-loglevel', 'error', ...encoder.device],
    ...['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=15', '-frames:v', '5'],
    ...['-vf', encoder.filter, ...encoder.codec, '-f', 'null', '-'],
  ];
  return new Promise((resolve) => {
    execFile('ffmpeg', args, { timeout: 5_000, killSignal: 'SIGKILL' }, (err, _out, stderr) =>
      resolve(err ? oneLine(stderr) || err.message : null),
    );
  });
}

/** What ffmpeg said, without the addresses that are different every time. */
const oneLine = (text: string) =>
  text
    .replace(/\[\w+ @ \w+\] /g, '')
    .trim()
    .replace(/\s*\n\s*/g, '; ')
    .slice(0, 300);

/** A hardware encoder that works, if there is one. It needs a driver: `i965-va-driver`, for one. */
export async function findEncoder(
  dev: string,
  test = works,
): Promise<{ encoder: Encoder } | { encoder: null; why: string }> {
  let why = 'no graphics device';
  for (const node of (await list(join(dev, 'dri'))).sort()) {
    if (!node.startsWith('renderD')) continue;
    const encoder = vaapi(join(dev, 'dri', node));
    const problem = await test(encoder);
    if (problem === null) return { encoder };
    why = problem;
  }
  return { encoder: null, why };
}
