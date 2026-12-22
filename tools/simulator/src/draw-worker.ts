import { parentPort } from 'node:worker_threads';
import { renderTestPattern, type PatternOptions } from './test-pattern.ts';

// The thread behind drawTestPattern().
parentPort!.on('message', ({ id, opts }: { id: number; opts: PatternOptions }) => {
  try {
    parentPort!.postMessage({ id, picture: renderTestPattern(opts) });
  } catch (err) {
    parentPort!.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
});
