// The key pair updates are signed with. Every installation makes its own (`pnpm signing-key`), so
// nothing about it is in the repository: the private half stays in secrets/ and the public half,
// which tablets check updates against, is derived from it when the agent is bundled.
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePublicKey } from '@panelkeeper/protocol';

const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** Where the private key is: `PK_SIGNING_KEY`, or `secrets/signing.key` in the repository. */
export function signingKeyFile(): string {
  return process.env.PK_SIGNING_KEY ?? join(repo, 'secrets/signing.key');
}

/** The public half of a PEM Ed25519 private key. */
export function publicKeyOf(privateKeyFile: string): KeyObject {
  return createPublicKey(createPrivateKey(readFileSync(privateKeyFile)));
}

/** `ed25519:<base64 SPKI>`, the form the controller's `PK_ARTIFACT_PUBLIC_KEY` takes. */
export function configValue(key: KeyObject): string {
  return `ed25519:${key.export({ format: 'der', type: 'spki' }).toString('base64')}`;
}

/** The PEM file tablets keep as /opt/panelkeeper/update-key.pem. */
export function pemOf(key: KeyObject): string {
  return key.export({ format: 'pem', type: 'spki' }).toString();
}

/**
 * The key tablets should trust: `PK_UPDATE_PUBLIC_KEY` (`ed25519:…`, for building without the
 * private key at hand), else the public half of the signing key.
 */
export function updatePublicKey(): KeyObject {
  const value = process.env.PK_UPDATE_PUBLIC_KEY;
  if (value) {
    const key = parsePublicKey(value);
    if (!key) throw new Error('PK_UPDATE_PUBLIC_KEY is not an ed25519:<base64> public key');
    return key;
  }
  const file = signingKeyFile();
  if (!existsSync(file)) {
    throw new Error(
      `no update signing key at ${file}. Make one with \`pnpm signing-key\` ` +
        '(see docs/updates.md), or set PK_UPDATE_PUBLIC_KEY=ed25519:… to build with only the public key.',
    );
  }
  return publicKeyOf(file);
}

/** Whether two public keys are the same key. */
export function sameKey(a: KeyObject, b: KeyObject): boolean {
  return configValue(a) === configValue(b);
}
