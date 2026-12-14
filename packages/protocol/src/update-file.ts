import { createPublicKey, verify, type KeyObject } from 'node:crypto';

/**
 * A `.pkupdate` file is one line of JSON (`UpdateHeader`) followed by the artifact itself, so an
 * update and its signature are uploaded as one file (docs/03-controller.md, Decisions).
 */
export interface UpdateHeader {
  panelkeeper: 1;
  platform: 'linux' | 'android';
  version: string;
  /** Of the artifact, i.e. without this line. */
  size: number;
  /** Hex SHA-256 of the artifact. */
  sha256: string;
  /** Base64 Ed25519 signature over the 32 SHA-256 bytes. */
  signature: string;
}

/** Longest header line accepted, including its newline. */
export const UPDATE_HEADER_MAX_BYTES = 4096;

/** Versions become directory names and URLs, so they are kept plain. */
export const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

export function encodeUpdateHeader(h: UpdateHeader): Buffer {
  return Buffer.from(JSON.stringify(h) + '\n');
}

/** Parses a header line; `null` if it isn't one. */
export function decodeUpdateHeader(line: string): UpdateHeader | null {
  let h: Partial<UpdateHeader> | null;
  try {
    h = JSON.parse(line) as Partial<UpdateHeader> | null;
  } catch {
    return null;
  }
  const ok =
    h?.panelkeeper === 1 &&
    (h.platform === 'linux' || h.platform === 'android') &&
    typeof h.version === 'string' &&
    VERSION_PATTERN.test(h.version) &&
    Number.isSafeInteger(h.size) &&
    typeof h.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(h.sha256) &&
    typeof h.signature === 'string' &&
    h.signature.length > 0;
  return ok ? (h as UpdateHeader) : null;
}

/** Reads `ed25519:<base64>` (SPKI DER, or the bare 32 bytes). `null` if it isn't a usable key. */
export function parsePublicKey(value: string): KeyObject | null {
  const m = /^ed25519:([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!m) return null;
  let der = Buffer.from(m[1]!, 'base64');
  if (der.length === 32) {
    if (der.every((b) => b === 0)) return null; // the "no key yet" placeholder
    der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), der]);
  }
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

/** `ed25519:<base64 SPKI DER>`, the form {@link parsePublicKey} reads and `PK_ARTIFACT_PUBLIC_KEY` takes. */
export function formatPublicKey(key: KeyObject): string {
  return `ed25519:${key.export({ format: 'der', type: 'spki' }).toString('base64')}`;
}

/** Whether `signature` (base64) is the key's signature over a hex SHA-256. */
export function verifyUpdate(sha256: string, signature: string, publicKey: string): boolean {
  const key = parsePublicKey(publicKey);
  if (!key) return false;
  return verify(null, Buffer.from(sha256, 'hex'), key, Buffer.from(signature, 'base64'));
}
