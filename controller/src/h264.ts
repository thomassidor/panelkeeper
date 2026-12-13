import { randomBytes } from 'node:crypto';

/** H.264 unit types. */
const Nal = { Keyframe: 5, Sps: 7, Pps: 8, Delimiter: 9, Filler: 12 } as const;
const AGGREGATE = 24;
const FRAGMENT = 28;
const MAX_PAYLOAD = 1200;
const CLOCK_PER_MS = 90;

const typeOf = (nal: Uint8Array) => (nal[0] ?? 0) & 0x1f;

/** The units in a piece of an H.264 byte stream, without their start codes. */
export function splitNals(data: Buffer): Buffer[] {
  const START = Buffer.from([0, 0, 1]);
  const nals: Buffer[] = [];
  let at = data.indexOf(START);
  while (at >= 0) {
    const from = at + 3;
    at = data.indexOf(START, from);
    let to = at < 0 ? data.length : at;
    while (to > from && data[to - 1] === 0) to--; // part of the next start code, or padding
    if (to > from) nals.push(data.subarray(from, to));
  }
  return nals;
}

export interface Parameters {
  sps: Buffer;
  pps: Buffer;
}

/** What a player needs before it can decode, if this picture carries it: keyframes do. */
export function parametersOf(nals: Buffer[]): Parameters | null {
  const sps = nals.find((n) => typeOf(n) === Nal.Sps && n.length >= 4);
  const pps = nals.find((n) => typeOf(n) === Nal.Pps);
  return sps && pps && nals.some((n) => typeOf(n) === Nal.Keyframe) ? { sps, pps } : null;
}

/** The SDP attributes for a stream with these parameters. */
export function sdpAttributes({ sps, pps }: Parameters): string {
  const sprop = `${sps.toString('base64')},${pps.toString('base64')}`;
  const profile = sps.toString('hex', 1, 4).toUpperCase();
  return [
    'a=rtpmap:96 H264/90000',
    `a=fmtp:96 packetization-mode=1;sprop-parameter-sets=${sprop};profile-level-id=${profile}`,
  ].join('\r\n');
}

/** Whether an RTP packet starts a keyframe, i.e. holds the parameters that come before one. */
export function startsKeyframe(packet: Buffer): boolean {
  const start = 12 + (packet[0]! & 0x0f) * 4;
  const type = typeOf(packet.subarray(start));
  return type === Nal.Sps || (type === AGGREGATE && typeOf(packet.subarray(start + 3)) === Nal.Sps);
}

/** Cuts pictures up into RTP packets (RFC 6184). */
export class Packetizer {
  private readonly ssrc = randomBytes(4);
  private sequence = randomBytes(2).readUInt16BE();
  private clock = randomBytes(4).readUInt32BE();
  private last: { capturedAt: number; arrivedAt: number } | null = null;

  /** The packets for one picture, captured at this time (ms). */
  packets(nals: Buffer[], capturedAt: number, now = Date.now()): Buffer[] {
    this.advance(capturedAt, now);
    const payloads: Buffer[] = [];
    const units = nals.filter((n) => typeOf(n) !== Nal.Delimiter && typeOf(n) !== Nal.Filler);
    const p = parametersOf(units);
    if (p && 5 + p.sps.length + p.pps.length <= MAX_PAYLOAD) {
      // Together in one packet, first, which is how viewers recognise a keyframe.
      const length = (n: Buffer) => Buffer.from([n.length >> 8, n.length & 0xff]);
      const nri = Math.max(p.sps[0]! & 0x60, p.pps[0]! & 0x60);
      const header = Buffer.from([nri | AGGREGATE]);
      payloads.push(Buffer.concat([header, length(p.sps), p.sps, length(p.pps), p.pps]));
      for (const own of [p.sps, p.pps]) units.splice(units.indexOf(own), 1);
    }
    for (const nal of units) {
      if (nal.length <= MAX_PAYLOAD) payloads.push(nal);
      else payloads.push(...fragments(nal));
    }
    return payloads.map((payload, i) => this.packet(payload, i === payloads.length - 1));
  }

  /** Follows the tablet's clock, or ours where that jumps, for example when it is set. */
  private advance(capturedAt: number, now: number): void {
    if (this.last) {
      const step = capturedAt - this.last.capturedAt;
      const ms = step > 0 && step < 5000 ? step : Math.max(1, now - this.last.arrivedAt);
      this.clock = (this.clock + ms * CLOCK_PER_MS) >>> 0;
    }
    this.last = { capturedAt, arrivedAt: now };
  }

  private packet(payload: Buffer, lastOfPicture: boolean): Buffer {
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = (lastOfPicture ? 0x80 : 0) | 96;
    header.writeUInt16BE(this.sequence, 2);
    header.writeUInt32BE(this.clock, 4);
    this.ssrc.copy(header, 8);
    this.sequence = (this.sequence + 1) & 0xffff;
    return Buffer.concat([header, payload]);
  }
}

function fragments(nal: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let at = 1; at < nal.length; at += MAX_PAYLOAD - 2) {
    const part = nal.subarray(at, at + MAX_PAYLOAD - 2);
    const start = at === 1 ? 0x80 : 0;
    const end = at + part.length === nal.length ? 0x40 : 0;
    const header = Buffer.from([(nal[0]! & 0xe0) | FRAGMENT, start | end | typeOf(nal)]);
    out.push(Buffer.concat([header, part]));
  }
  return out;
}
