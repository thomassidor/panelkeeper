const START = Buffer.from([0, 0, 1]);
const Nal = { Picture: 1, Keyframe: 5, Sps: 7 } as const;

/** Whether a picture can be decoded without the ones before it. */
export function isKeyframe(picture: Buffer): boolean {
  for (let at = picture.indexOf(START); at >= 0; at = picture.indexOf(START, at + 3)) {
    const type = (picture[at + 3] ?? 0) & 0x1f;
    if (type === Nal.Keyframe || type === Nal.Sps) return true;
    if (type === Nal.Picture) return false;
  }
  return false;
}

/**
 * Cuts an H.264 byte stream into pictures, for encoders that start each with an access unit
 * delimiter. A picture is only known to be complete when the next one starts.
 */
export class PictureSplitter {
  private static readonly DELIMITER = Buffer.from([0, 0, 1, 9]);
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const pictures: Buffer[] = [];
    for (;;) {
      let next = this.buf.indexOf(PictureSplitter.DELIMITER, 4);
      if (next < 0) return pictures;
      if (this.buf[next - 1] === 0) next -= 1; // start codes may have another zero
      pictures.push(Buffer.from(this.buf.subarray(0, next)));
      this.buf = this.buf.subarray(next);
    }
  }
}

/**
 * Decides which pictures of a stream to send (protocol §6). A JPEG that can't be sent is simply
 * skipped. After a lost H.264 picture, or at the start, nothing is any use until the next keyframe.
 */
export class FrameGate {
  private readonly codec: 'jpeg' | 'h264';
  private needsKeyframe = true;

  constructor(codec: 'jpeg' | 'h264') {
    this.codec = codec;
  }

  /** `send` returns whether it could. */
  offer(picture: Buffer, send: () => boolean): void {
    if (this.codec === 'h264' && this.needsKeyframe && !isKeyframe(picture)) return;
    this.needsKeyframe = !send();
  }
}
