import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { encodeUpdateHeader, type UpdateHeader } from '@panelkeeper/protocol';

/** Writes `artifact` as a signed `.pkupdate` file. `keyFile` is a PEM Ed25519 private key. */
export function writeUpdateFile(opts: {
  artifact: string;
  platform: UpdateHeader['platform'];
  version: string;
  keyFile: string;
  out: string;
}): void {
  const data = readFileSync(opts.artifact);
  const digest = createHash('sha256').update(data).digest();
  const header = encodeUpdateHeader({
    panelkeeper: 1,
    platform: opts.platform,
    version: opts.version,
    size: data.length,
    sha256: digest.toString('hex'),
    signature: sign(null, digest, createPrivateKey(readFileSync(opts.keyFile))).toString('base64'),
  });
  writeFileSync(opts.out, Buffer.concat([header, data]));
}
