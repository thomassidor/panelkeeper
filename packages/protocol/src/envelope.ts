import { PROTOCOL_VERSION } from './version.ts';

/** The `v` and `ts` envelope fields for a message sent now. */
export function envelope(now: Date = new Date()): { v: number; ts: string } {
  return { v: PROTOCOL_VERSION, ts: now.toISOString() };
}
