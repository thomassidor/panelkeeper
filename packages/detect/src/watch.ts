import { execFile } from 'node:child_process';
import { INPUT_FILTER, SIZE, type PersonDetector } from './detector.ts';

/** The camera pictures to look for people in, on a tablet or at the controller: enough, little more. */
export const DETECTION_PICTURES = { fps: 2, maxWidth: 640, quality: 70 } as const;

/**
 * Turns "is there a person in this picture" into "someone came" and "they left": seen at once,
 * gone after `goneAfterMs` (10 s) without a sighting, so that a person the model misses in a
 * picture or two, or who turns away for a moment, doesn't make it flicker.
 */
export class Presence {
  private present = false;
  private lastSeen = 0;
  private readonly goneAfterMs: number;

  constructor(goneAfterMs: number) {
    this.goneAfterMs = goneAfterMs;
  }

  /** A picture was looked at: `score` of the surest person in it, or null. Returns a change. */
  update(score: number | null, now: number): boolean | null {
    if (score !== null) {
      this.lastSeen = now;
      if (this.present) return null;
      this.present = true;
      return true;
    }
    return this.tick(now);
  }

  /** Time passed without a picture to look at. */
  tick(now: number): boolean | null {
    if (!this.present || now - this.lastSeen < this.goneAfterMs) return null;
    this.present = false;
    return false;
  }

  /** Watching stopped: if someone was there, they're gone now (as far as anyone can tell). */
  stop(): boolean | null {
    if (!this.present) return null;
    this.present = false;
    return false;
  }
}

export interface PersonWatchOptions {
  detector: PersonDetector;
  /** Someone came (true) or left (false); `score` is how sure the sighting was. */
  onChange: (present: boolean, score: number) => void;
  log?: (message: string) => void;
  /** At most one picture this often. Default 500 ms. */
  intervalMs?: number;
  /** Gone after this long without a sighting. Default 10 s. */
  goneAfterMs?: number;
  minScore?: number;
  ffmpeg?: string;
}

/**
 * Watches a stream of JPEGs for people. Pictures that come sooner than `intervalMs` after the last,
 * or while one is still being looked at, are skipped, so the cost doesn't depend on the camera's
 * frame rate. Each picture gets its own short ffmpeg run, which makes it the model's input: one
 * that stays open holds each picture back until the next one arrives.
 */
export class PersonWatch {
  private readonly opts: Required<Omit<PersonWatchOptions, 'log'>> &
    Pick<PersonWatchOptions, 'log'>;
  private readonly presence: Presence;
  private busy = false;
  private lastPicture = -Infinity;
  private lastScore = 0;
  private stopped = false;
  private readonly timer: NodeJS.Timeout;

  constructor(opts: PersonWatchOptions) {
    // Defaults by destructuring, not spreading: an option given as undefined must not erase one.
    const { intervalMs = 500, goneAfterMs = 10_000, minScore = 0.5, ffmpeg = 'ffmpeg' } = opts;
    this.opts = { ...opts, intervalMs, goneAfterMs, minScore, ffmpeg };
    this.presence = new Presence(this.opts.goneAfterMs);
    this.timer = setInterval(() => this.report(this.presence.tick(Date.now())), 1000);
    this.timer.unref();
  }

  /** A picture from the camera. Most are skipped; see the class. */
  push(jpeg: Buffer, now = Date.now()): void {
    if (this.stopped || this.busy || now - this.lastPicture < this.opts.intervalMs) return;
    this.lastPicture = now;
    this.busy = true;
    void this.look(jpeg).finally(() => (this.busy = false));
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.report(this.presence.stop());
  }

  private async look(jpeg: Buffer): Promise<void> {
    try {
      const bgr = await toModelInput(this.opts.ffmpeg, jpeg);
      const people = await this.opts.detector.detect(bgr, this.opts.minScore);
      if (this.stopped) return;
      const score = people[0]?.score ?? null;
      if (score !== null) this.lastScore = score;
      this.report(this.presence.update(score, Date.now()));
    } catch (err) {
      this.opts.log?.(`person detection: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private report(change: boolean | null): void {
    if (change !== null) this.opts.onChange(change, this.lastScore);
  }
}

/** A JPEG as the model's input, made by ffmpeg. */
function toModelInput(ffmpeg: string, jpeg: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0'];
    args.push('-vf', INPUT_FILTER, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1');
    const child = execFile(
      ffmpeg,
      args,
      { encoding: 'buffer', maxBuffer: FRAME_BYTES * 2, timeout: 10_000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`ffmpeg: ${stderr.toString().trim() || err.message}`));
        else if (stdout.length !== FRAME_BYTES) reject(new Error('ffmpeg gave no picture'));
        else resolve(stdout);
      },
    );
    child.stdin?.on('error', () => {}); // the callback reports it
    child.stdin?.end(jpeg);
  });
}

const FRAME_BYTES = SIZE * SIZE * 3;
