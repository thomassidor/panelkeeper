import { spawn } from 'node:child_process';
import { PictureSplitter } from '@panelkeeper/agent-core';

/** A stand-in for a tablet's hardware encoder: ffmpeg, from JPEGs to one H.264 picture each. */
export function h264Encoder(
  onPicture: (data: Buffer) => void,
  onEnd: (why: string) => void,
): { push(jpeg: Buffer): void; close(): void } {
  // prettier-ignore
  const p = spawn('ffmpeg', [
    '-loglevel', 'error', '-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0',
    '-use_wallclock_as_timestamps', '1', '-f', 'mjpeg', '-i', 'pipe:0',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-x264-params', 'aud=1',
    '-force_key_frames', 'expr:gte(t,n_forced*2)', '-f', 'h264', '-flush_packets', '1', 'pipe:1',
  ]);
  const splitter = new PictureSplitter();
  let closed = false;
  p.stdout.on('data', (d: Buffer) => {
    for (const picture of splitter.push(d)) onPicture(picture);
  });
  p.stdin.on('error', () => undefined);
  p.on('error', (err) => !closed && onEnd(err.message));
  p.on('close', () => !closed && onEnd('ffmpeg ended'));
  return {
    push: (jpeg) => void p.stdin.write(jpeg),
    close() {
      closed = true;
      p.kill('SIGKILL');
    },
  };
}
