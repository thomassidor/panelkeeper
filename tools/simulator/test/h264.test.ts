import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { isKeyframe } from '@panelkeeper/agent-core';
import { h264Encoder } from '../src/h264.ts';
import { renderTestPattern } from '../src/test-pattern.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg && !process.env.CI)('the simulated video encoder', () => {
  it('makes a keyframe every 2 s, for viewers that join later (protocol §6)', async () => {
    const jpeg = renderTestPattern({
      kind: 'camera',
      width: 320,
      height: 200,
      quality: 60,
      label: 'sim-1',
      seed: 1,
    });
    const pictures: boolean[] = [];
    let ended = '';
    const encoder = h264Encoder(
      (data) => pictures.push(isKeyframe(data)),
      (why) => (ended = why),
    );
    const timer = setInterval(() => encoder.push(jpeg), 100);
    await new Promise((r) => setTimeout(r, 5_500));
    clearInterval(timer);
    encoder.close();
    expect(ended).toBe('');
    expect(pictures[0]).toBe(true);
    const keyframes = pictures.filter(Boolean).length;
    expect(keyframes).toBeGreaterThanOrEqual(2);
    expect(keyframes).toBeLessThanOrEqual(4); // and not every picture
  }, 15_000);
});
