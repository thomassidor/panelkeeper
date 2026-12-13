import { describe, expect, it } from 'vitest';
import { FrameGate, PictureSplitter, isKeyframe } from '../src/index.ts';

const picture = (...types: number[]) =>
  Buffer.concat(types.map((t, i) => Buffer.from([...(i ? [] : [0]), 0, 0, 1, t, 42, i])));
const key = picture(9, 0x67, 0x68, 0x65);
const other = picture(9, 0x61);

describe('H.264', () => {
  it('tells keyframes apart', () => {
    expect([key, other, Buffer.alloc(0)].map(isKeyframe)).toEqual([true, false, false]);
  });

  it('is cut into pictures, wherever the pieces it comes in end', () => {
    const all = Buffer.concat([key, other, other, key]);
    for (let cut = 1; cut < all.length; cut++) {
      const s = new PictureSplitter();
      const out = [...s.push(all.subarray(0, cut)), ...s.push(all.subarray(cut))];
      expect(out, `cut at ${cut}`).toEqual([key, other, other]); // the last may not be complete
    }
  });

  const sent = (codec: 'jpeg' | 'h264', pictures: [Buffer, boolean][]) => {
    const gate = new FrameGate(codec);
    const out: number[] = [];
    pictures.forEach(([p, works], i) =>
      gate.offer(p, () => {
        if (works) out.push(i);
        return works;
      }),
    );
    return out;
  };

  it('waits for a keyframe at the start and after a lost picture', () => {
    expect(
      sent('h264', [
        [other, true],
        [key, true],
        [other, true],
        [other, false],
        [other, true],
        [key, false],
        [key, true],
      ]),
    ).toEqual([1, 2, 6]);
  });

  it('does not hold back JPEGs', () => {
    expect(
      sent('jpeg', [
        [other, true],
        [other, false],
        [other, true],
      ]),
    ).toEqual([0, 2]);
  });
});
