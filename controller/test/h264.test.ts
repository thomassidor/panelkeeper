import { describe, expect, it } from 'vitest';
import { Packetizer, parametersOf, sdpAttributes, splitNals, startsKeyframe } from '../src/h264.ts';

const start3 = Buffer.from([0, 0, 1]);
const start4 = Buffer.from([0, 0, 0, 1]);
const sps = Buffer.from([0x67, 0x42, 0xc0, 0x1f, 0xaa]);
const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80 | 1]);
const aud = Buffer.from([0x09, 0xf0]);
const unit = (type: number, size: number) =>
  Buffer.concat([Buffer.from([0x60 | type]), Buffer.alloc(size - 1, 0x5a)]);

describe('splitNals', () => {
  it('finds units after either kind of start code', () => {
    const idr = unit(5, 40);
    const data = Buffer.concat([start4, sps, start4, pps, start3, idr, Buffer.from([0, 0])]);
    expect(splitNals(data)).toEqual([sps, pps, idr]);
  });

  it('finds none in something else', () => {
    expect(splitNals(Buffer.from('ffd8ffe0', 'hex'))).toEqual([]);
    expect(splitNals(Buffer.alloc(0))).toEqual([]);
    expect(splitNals(Buffer.from([0, 0, 1]))).toEqual([]);
  });
});

describe('parametersOf', () => {
  it('takes them from keyframes only', () => {
    expect(parametersOf([sps, pps, unit(5, 10)])).toEqual({ sps, pps });
    expect(parametersOf([unit(1, 10)])).toBeNull();
    expect(parametersOf([sps, pps])).toBeNull();
  });

  it('become an SDP', () => {
    expect(sdpAttributes({ sps, pps })).toContain('profile-level-id=42C01F');
    expect(sdpAttributes({ sps, pps })).toContain(
      `sprop-parameter-sets=${sps.toString('base64')},${pps.toString('base64')}`,
    );
  });
});

describe('Packetizer', () => {
  /** What a player does: puts the units back together. */
  const reassemble = (packets: Buffer[]): Buffer[] => {
    const nals: Buffer[] = [];
    for (const p of packets) {
      const body = p.subarray(12);
      const type = body[0]! & 0x1f;
      if (type === 24) {
        for (let at = 1; at < body.length;) {
          const length = body.readUInt16BE(at);
          nals.push(body.subarray(at + 2, at + 2 + length));
          at += 2 + length;
        }
      } else if (type === 28) {
        if (body[1]! & 0x80) nals.push(Buffer.from([(body[0]! & 0xe0) | (body[1]! & 0x1f)]));
        nals.push(Buffer.concat([nals.pop()!, body.subarray(2)]));
      } else nals.push(body);
    }
    return nals;
  };

  it('keeps a picture whole, in packets that fit', () => {
    for (const size of [2, 1199, 1200, 1201, 2397, 2398, 60_000]) {
      const idr = unit(5, size);
      const packets = new Packetizer().packets([aud, sps, pps, idr], 1000);
      expect(reassemble(packets)).toEqual([sps, pps, idr]);
      expect(Math.max(...packets.map((p) => p.length))).toBeLessThanOrEqual(1212);
      expect(packets.map((p) => p[1]! >> 7).indexOf(1)).toBe(packets.length - 1);
      expect(packets.map(startsKeyframe)).toEqual(packets.map((_, i) => i === 0));
    }
  });

  it('numbers the packets and times the pictures', () => {
    const z = new Packetizer();
    const first = z.packets([unit(5, 3000)], 1000, 0);
    const second = z.packets([unit(1, 10)], 1066, 70);
    const all = [...first, ...second].map((p) => p.readUInt16BE(2));
    all.slice(1).forEach((n, i) => expect(n).toBe((all[i]! + 1) & 0xffff));
    const time = (p: Buffer[]) => p[0]!.readUInt32BE(4);
    expect((time(second) - time(first)) >>> 0).toBe(66 * 90);
    // The tablet's clock was set back an hour: go by when it arrived.
    const third = z.packets([unit(1, 10)], 1066 - 3_600_000, 170);
    expect((time(third) - time(second)) >>> 0).toBe(100 * 90);
  });
});
