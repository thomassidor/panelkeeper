import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * SHA-256 hex of a long random secret: a device secret (Decision 30). Unguessable, so no slow hash
 * is needed, and checking one costs nothing on every connect. API and enrollment tokens are kept
 * the same way, by keeperkit's `createTokens`.
 */
export function secretDigest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Whether `secret` is the one whose `secretDigest` is `digest`, in constant time. */
export function digestMatches(secret: string, digest: string): boolean {
  const a = Buffer.from(secretDigest(secret), 'hex');
  const b = Buffer.from(digest, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A new device secret: 32 random bytes, base64. */
export function newDeviceSecret(): string {
  return randomBytes(32).toString('base64');
}

/** Whether a stored hash is an argon2id one, as releases before keeperkit made them. */
export function isArgon2(hash: string): boolean {
  return hash.startsWith('$argon2id$');
}

const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/**
 * Verifies a secret against an argon2id PHC string. Only for hashes earlier releases stored: an
 * admin password hash not yet made again, and device secrets replaced at their next connect.
 */
export async function verifyArgon2(secret: string, phc: string): Promise<boolean> {
  const m = PHC.exec(phc);
  if (!m) return false;
  const expected = Buffer.from(m[5]!, 'base64');
  const actual = await new Promise<Buffer>((resolve, reject) =>
    argon2(
      'argon2id',
      {
        message: secret,
        nonce: Buffer.from(m[4]!, 'base64'),
        memory: Number(m[1]),
        passes: Number(m[2]),
        parallelism: Number(m[3]),
        tagLength: expected.length,
      },
      (err, key) => (err ? reject(err) : resolve(key)),
    ),
  );
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
