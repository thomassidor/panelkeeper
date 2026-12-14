import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decodeUpdateHeader,
  encodeUpdateHeader,
  formatPublicKey,
  parsePublicKey,
  verifyUpdate,
  type UpdateHeader,
} from '../src/index.ts';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const spki = publicKey.export({ format: 'der', type: 'spki' });
const sha256 = createHash('sha256').update('artifact').digest('hex');
const signature = sign(null, Buffer.from(sha256, 'hex'), privateKey).toString('base64');

describe('update files', () => {
  const header: UpdateHeader = {
    panelkeeper: 1,
    platform: 'linux',
    version: '0.2.0-abc1234',
    size: 8,
    sha256,
    signature,
  };

  it('round-trips the header as one line', () => {
    const line = encodeUpdateHeader(header).toString();
    expect(line.endsWith('\n')).toBe(true);
    expect(line.trimEnd()).not.toContain('\n');
    expect(decodeUpdateHeader(line)).toEqual(header);
  });

  it.each([
    ['not JSON', 'hello'],
    ['null', 'null'],
    ['a path as version', JSON.stringify({ ...header, version: '../../etc' })],
    ['an unknown platform', JSON.stringify({ ...header, platform: 'windows' })],
    ['a short hash', JSON.stringify({ ...header, sha256: 'ab' })],
    ['no signature', JSON.stringify({ ...header, signature: '' })],
  ])('refuses %s', (_what, line) => {
    expect(decodeUpdateHeader(line)).toBeNull();
  });
});

describe('update signatures', () => {
  const key = `ed25519:${spki.toString('base64')}`;
  const bare = `ed25519:${spki.subarray(-32).toString('base64')}`;
  const none = `ed25519:${Buffer.alloc(32).toString('base64')}`;

  it('accepts the right key, in either form', () => {
    expect(verifyUpdate(sha256, signature, key)).toBe(true);
    expect(verifyUpdate(sha256, signature, bare)).toBe(true);
  });

  it('refuses another hash, another signature, another key and no key', () => {
    const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
    const hash = createHash('sha256').update('tampered').digest('hex');
    expect(verifyUpdate(hash, signature, key)).toBe(false);
    expect(verifyUpdate(sha256, Buffer.alloc(64).toString('base64'), key)).toBe(false);
    expect(verifyUpdate(sha256, 'nonsense', key)).toBe(false);
    expect(verifyUpdate(sha256, signature, `ed25519:${other.toString('base64')}`)).toBe(false);
    expect(verifyUpdate(sha256, signature, none)).toBe(false);
    expect(parsePublicKey('rsa:abcd')).toBeNull();
  });

  it('writes a key in the form it reads', () => {
    expect(formatPublicKey(publicKey)).toBe(key);
    expect(formatPublicKey(parsePublicKey(bare)!)).toBe(key);
  });
});
