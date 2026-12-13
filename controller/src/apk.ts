import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';

// Where Android keeps an APK's signatures: https://source.android.com/docs/security/features/apksigning/v2
const SIGNING_BLOCK_MAGIC = 'APK Sig Block 42';
const SCHEME_V2 = 0x7109871a;
const SCHEME_V3 = 0xf05368c0;
const END_RECORD_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;
const MAX_BLOCK_BYTES = 16 * 1024 * 1024;

/**
 * The base64url SHA-256 of the certificate that signed an APK, which a provisioning QR code
 * needs (docs/05-agent-android.md §1). Throws if the file isn't a signed APK. It doesn't check
 * the signature: Android does that when it installs the app.
 */
export async function apkSignatureChecksum(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    const cert = firstCertificate(await signingBlock(file));
    return createHash('sha256').update(cert).digest('base64url');
  } catch (err) {
    if (err instanceof RangeError) throw new Error('damaged APK signature', { cause: err });
    throw err;
  } finally {
    await file.close();
  }
}

async function read(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await file.read(buf, 0, length, position);
  if (position < 0 || bytesRead !== length) throw new Error('not an APK');
  return buf;
}

/** The id-value pairs between the zip's contents and its central directory. */
async function signingBlock(file: FileHandle): Promise<Buffer> {
  const { size } = await file.stat();
  const tail = await read(
    file,
    Math.max(0, size - END_RECORD_BYTES - MAX_COMMENT_BYTES),
    Math.min(size, END_RECORD_BYTES + MAX_COMMENT_BYTES),
  );
  const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0 || tail.length - end < END_RECORD_BYTES) throw new Error('not an APK');
  const directory = tail.readUInt32LE(end + 16);

  // …[size: 8 bytes][pairs][size again: 8 bytes][magic: 16 bytes][central directory]
  if (directory < 32) throw new Error('not a signed APK');
  const footer = await read(file, directory - 24, 24);
  if (footer.toString('latin1', 8) !== SIGNING_BLOCK_MAGIC) throw new Error('not a signed APK');
  const blockSize = Number(footer.readBigUInt64LE(0));
  if (blockSize < 24 || blockSize > MAX_BLOCK_BYTES) throw new Error('damaged APK signature');
  return read(file, directory - blockSize, blockSize - 24);
}

function firstCertificate(pairs: Buffer): Buffer {
  const schemes = new Map<number, Buffer>();
  for (let at = 0; at < pairs.length;) {
    const length = Number(pairs.readBigUInt64LE(at));
    if (length < 4 || at + 8 + length > pairs.length) throw new Error('damaged APK signature');
    schemes.set(pairs.readUInt32LE(at + 8), pairs.subarray(at + 12, at + 8 + length));
    at += 8 + length;
  }
  const scheme = schemes.get(SCHEME_V3) ?? schemes.get(SCHEME_V2);
  if (!scheme) throw new Error('not a signed APK');
  // signers → first signer → signed data → [digests, certificates] → first certificate
  const signedData = prefixed(prefixed(prefixed(scheme)));
  const digests = prefixed(signedData);
  const cert = prefixed(prefixed(signedData.subarray(4 + digests.length)));
  if (cert.length === 0) throw new Error('damaged APK signature');
  return cert;
}

/** The first of a run of values that each start with their length. */
function prefixed(buf: Buffer): Buffer {
  const length = buf.readUInt32LE(0);
  if (4 + length > buf.length) throw new Error('damaged APK signature');
  return buf.subarray(4, 4 + length);
}
