import { randomBytes } from 'node:crypto';
import { MEDIA_ID_MAX_LENGTH } from './constants.ts';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function encodeRandom(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += CROCKFORD[b & 31];
  return out;
}

function encodeTime(ms: number, length: number): string {
  let out = '';
  let t = ms;
  for (let i = 0; i < length; i++) {
    out = CROCKFORD[t % 32]! + out;
    t = Math.floor(t / 32);
  }
  return out;
}

/** A ULID (26 chars, time-sortable). Used for message ids such as `cmd.id`. */
export function ulid(now: number = Date.now()): string {
  return encodeTime(now, 10) + encodeRandom(16);
}

/**
 * A 16-char random id for `streamId` / `mediaId`. These travel in the fixed 16-byte field of
 * binary media frames, so they can't be ULIDs.
 */
export function mediaId(): string {
  return encodeRandom(MEDIA_ID_MAX_LENGTH);
}

/** Matches valid `streamId` / `mediaId` values. */
export const MEDIA_ID_PATTERN = '^[0-9A-Za-z_-]{1,16}$';
