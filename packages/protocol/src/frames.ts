import { MEDIA_ID_MAX_LENGTH } from './constants.ts';

/** Binary frame kind (docs/02-protocol.md §6). */
export const FrameKind = { Screen: 1, Camera: 2 } as const;
export type FrameKind = (typeof FrameKind)[keyof typeof FrameKind];

/** What a picture shows: the screen, or a camera. */
export type MediaSource = 'screen' | 'camera';
/** The frame kind that carries pictures of `source`. */
export const frameKindOf = (source: MediaSource): FrameKind =>
  source === 'screen' ? FrameKind.Screen : FrameKind.Camera;

export const FRAME_HEADER_LENGTH = 1 + MEDIA_ID_MAX_LENGTH + 8;

export interface MediaFrame {
  kind: FrameKind;
  /** streamId for stream frames, mediaId for one-shot captures. */
  id: string;
  /** Capture time, ms since epoch. */
  capturedAt: number;
  /** JPEG bytes. */
  payload: Uint8Array;
}

/** The bytes of a WebSocket message, in whichever of its forms `ws` hands it over. */
export function messageBytes(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

export function encodeMediaFrame(frame: MediaFrame): Buffer {
  const idBytes = Buffer.from(frame.id, 'ascii');
  if (idBytes.length === 0 || idBytes.length > MEDIA_ID_MAX_LENGTH) {
    throw new RangeError(`media id must be 1–${MEDIA_ID_MAX_LENGTH} ASCII bytes: ${frame.id}`);
  }
  const out = Buffer.alloc(FRAME_HEADER_LENGTH + frame.payload.length);
  out.writeUInt8(frame.kind, 0);
  idBytes.copy(out, 1);
  out.writeBigUInt64BE(BigInt(frame.capturedAt), 1 + MEDIA_ID_MAX_LENGTH);
  out.set(frame.payload, FRAME_HEADER_LENGTH);
  return out;
}

export function decodeMediaFrame(data: Uint8Array): MediaFrame {
  if (data.length < FRAME_HEADER_LENGTH) throw new RangeError('media frame too short');
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const kind = buf.readUInt8(0);
  if (kind !== FrameKind.Screen && kind !== FrameKind.Camera) {
    throw new RangeError(`unknown media frame kind ${kind}`);
  }
  const idField = buf.subarray(1, 1 + MEDIA_ID_MAX_LENGTH);
  const end = idField.indexOf(0);
  const id = idField.subarray(0, end === -1 ? MEDIA_ID_MAX_LENGTH : end).toString('ascii');
  const capturedAt = Number(buf.readBigUInt64BE(1 + MEDIA_ID_MAX_LENGTH));
  return { kind, id, capturedAt, payload: buf.subarray(FRAME_HEADER_LENGTH) };
}
