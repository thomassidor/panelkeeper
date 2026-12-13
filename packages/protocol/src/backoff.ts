import { Timing } from './constants.ts';

/**
 * Reconnect delay for the given attempt (0-based): 1 s, 2 s, 4 s … capped at 60 s, ±20 % jitter.
 * `random` returns a value in [0, 1); injectable for tests.
 */
export function backoffDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(Timing.backoffInitialMs * 2 ** Math.max(0, attempt), Timing.backoffMaxMs);
  const jitter = (random() * 2 - 1) * Timing.backoffJitter;
  return Math.round(base * (1 + jitter));
}
