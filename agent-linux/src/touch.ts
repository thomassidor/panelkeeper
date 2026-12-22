import { spawn, type ChildProcess } from 'node:child_process';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { readAttr } from './sysfs.ts';

// linux/input-event-codes.h
const EV_KEY = 0x01;
const EV_ABS = 0x03;
const BTN_TOUCH = 0x14a;
const ABS_MT_TRACKING_ID = 0x39;
/** struct input_event on 64-bit: timeval (16) + type (2) + code (2) + value (4). */
export const INPUT_EVENT_SIZE = 24;

/** True if this batch of input events contains a finger going down. */
export function containsTouchDown(buf: Buffer): boolean {
  for (let off = 0; off + INPUT_EVENT_SIZE <= buf.length; off += INPUT_EVENT_SIZE) {
    const type = buf.readUInt16LE(off + 16);
    const code = buf.readUInt16LE(off + 18);
    const value = buf.readInt32LE(off + 20);
    if (type === EV_KEY && code === BTN_TOUCH && value === 1) return true;
    if (type === EV_ABS && code === ABS_MT_TRACKING_ID && value >= 0) return true;
  }
  return false;
}

/**
 * Finds touchscreens in /proc/bus/input/devices: devices with multitouch position axes
 * (ABS bits 0x35/0x36) and no relative axes (which would make them a touchpad or mouse).
 */
export function parseInputDevices(text: string): { name: string; event: string }[] {
  const found: { name: string; event: string }[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const name = /^N: Name="(.*)"$/m.exec(block)?.[1] ?? '';
    const event = /^H: Handlers=.*\b(event\d+)\b/m.exec(block)?.[1];
    const abs = /^B: ABS=([0-9a-f ]+)$/m.exec(block)?.[1];
    if (!event || !abs || /^B: REL=/m.test(block)) continue;
    // The bitmap is printed as space-separated longs, most significant first.
    const words = abs.trim().split(/\s+/).reverse();
    const low = BigInt(`0x${words[0] ?? '0'}`);
    const hasMtPosition = ((low >> 0x35n) & 1n) === 1n && ((low >> 0x36n) & 1n) === 1n;
    if (hasMtPosition || /touch/i.test(name)) found.push({ name, event });
  }
  return found;
}

export async function findTouchscreens(proc: string, dev: string) {
  const text = (await readAttr(proc, 'bus/input/devices')) ?? '';
  return parseInputDevices(text).map((d) => ({ ...d, path: join(dev, 'input', d.event) }));
}

/**
 * Reads a touchscreen's evdev node (a udev rule lets the agent read touchscreens, and nothing
 * else: Decision 35) and calls `onTouch` when a finger goes down. Works even when the page has crashed; it doesn't grab the device, so the
 * browser still gets every touch.
 *
 * A `cat` process does the reading. Reading the node ourselves would block one of Node's four
 * file threads until somebody touches the screen, and nothing can interrupt that: the agent
 * couldn't exit, and after a few restarts of the reader its DNS lookups hung (Decision 17).
 */
export class TouchReader {
  private cat: ChildProcess | null = null;
  private stopped = false;
  private readonly path: string;
  private readonly onTouch: () => void;
  /** The reading stopped by itself: the screen went away, or `cat` was killed. */
  private readonly onEnd: (why: string) => void;

  constructor(path: string, onTouch: () => void, onEnd: (why: string) => void) {
    this.path = path;
    this.onTouch = onTouch;
    this.onEnd = onEnd;
  }

  async start(): Promise<void> {
    const node = await open(this.path, 'r'); // opened here, so that a failure is reported here
    try {
      const cat = spawn('cat', [], { stdio: [node.fd, 'pipe', 'ignore'] });
      this.cat = cat;
      cat.on('error', (err) => this.ended(err.message));
      cat.on('exit', (code, signal) => this.ended(`cat exited (${signal ?? code})`));
      let rest: Buffer = Buffer.alloc(0);
      cat.stdout?.on('data', (chunk: Buffer) => {
        const data = Buffer.concat([rest, chunk]);
        const whole = data.length - (data.length % INPUT_EVENT_SIZE);
        rest = data.subarray(whole);
        if (!this.stopped && containsTouchDown(data.subarray(0, whole))) this.onTouch();
      });
    } finally {
      await node.close();
    }
  }

  stop(): void {
    this.stopped = true;
    this.cat?.kill();
  }

  private ended(why: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.onEnd(why);
  }
}
