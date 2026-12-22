import { Worker } from 'node:worker_threads';
import type { PatternOptions } from './test-pattern.ts';

interface Waiting {
  resolve(picture: Buffer): void;
  reject(err: Error): void;
}
type Answer = { id: number; picture: Uint8Array } | { id: number; error: string };

let worker: Worker | null = null;
let lastId = 0;
const waiting = new Map<number, Waiting>();

/**
 * renderTestPattern() in a thread of its own, which all simulated tablets share. A big picture takes
 * a slow computer over 100 ms, and simulated tablets often run in one process with the controller:
 * a video drawn there leaves it no time to answer, and it takes the tablet for offline.
 */
export function drawTestPattern(opts: PatternOptions): Promise<Buffer> {
  worker ??= start();
  const id = ++lastId;
  const drawn = new Promise<Buffer>((resolve, reject) => waiting.set(id, { resolve, reject }));
  worker.postMessage({ id, opts });
  return drawn;
}

function start(): Worker {
  const w = new Worker(new URL('./draw-worker.ts', import.meta.url));
  w.on('message', (answer: Answer) => {
    const caller = waiting.get(answer.id);
    waiting.delete(answer.id);
    if ('error' in answer) caller?.reject(new Error(answer.error));
    else {
      const { buffer, byteOffset, byteLength } = answer.picture;
      caller?.resolve(Buffer.from(buffer, byteOffset, byteLength));
    }
  });
  w.on('error', (err: Error) => {
    worker = null; // the next picture starts another
    for (const caller of waiting.values()) caller.reject(err);
    waiting.clear();
  });
  w.unref(); // no reason to keep the process running
  return w;
}
