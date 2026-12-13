import { describe, expect, it } from 'vitest';
import {
  FRAME_HEADER_LENGTH,
  FrameKind,
  decodeMediaFrame,
  encodeMediaFrame,
  mediaId,
} from '@panelkeeper/protocol';

describe('media frames', () => {
  it('round-trips', () => {
    const payload = Uint8Array.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    const frame = { kind: FrameKind.Camera, id: mediaId(), capturedAt: 1_796_000_000_123, payload };
    const buf = encodeMediaFrame(frame);
    expect(buf.length).toBe(FRAME_HEADER_LENGTH + payload.length);
    const decoded = decodeMediaFrame(buf);
    expect(decoded.kind).toBe(frame.kind);
    expect(decoded.id).toBe(frame.id);
    expect(decoded.capturedAt).toBe(frame.capturedAt);
    expect([...decoded.payload]).toEqual([...payload]);
  });

  it('pads short ids with NUL and matches the documented layout', () => {
    const buf = encodeMediaFrame({
      kind: FrameKind.Screen,
      id: 'abc',
      capturedAt: 258,
      payload: Uint8Array.of(9),
    });
    expect(buf[0]).toBe(1);
    expect(buf.subarray(1, 4).toString('ascii')).toBe('abc');
    expect([...buf.subarray(4, 17)]).toEqual(new Array(13).fill(0));
    expect([...buf.subarray(17, 25)]).toEqual([0, 0, 0, 0, 0, 0, 1, 2]);
    expect(buf[25]).toBe(9);
    expect(decodeMediaFrame(buf).id).toBe('abc');
  });

  it('rejects ids longer than 16 bytes and bad frames', () => {
    expect(() =>
      encodeMediaFrame({
        kind: 1,
        id: '01JEX5R0A1B2C3D4E5F6G7H8J9',
        capturedAt: 0,
        payload: new Uint8Array(),
      }),
    ).toThrow(RangeError);
    expect(() => decodeMediaFrame(new Uint8Array(10))).toThrow(RangeError);
    const bad = encodeMediaFrame({ kind: 1, id: 'x', capturedAt: 0, payload: new Uint8Array() });
    bad[0] = 7;
    expect(() => decodeMediaFrame(bad)).toThrow(/kind 7/);
  });
});
