// pnpm signing-key
//
// Makes the key pair that signs your updates, once, and prints its public half. The private half
// stays in secrets/ (gitignored; PK_SIGNING_KEY puts it elsewhere): back it up, because without it
// tablets accept no more updates until a new public key is put on each of them by hand.
//
// The public half goes to the controller (PK_ARTIFACT_PUBLIC_KEY) and, by way of every Linux agent
// build, to the tablets. Run it again at any time to print it.
import { existsSync } from 'node:fs';
import { formatPublicKey } from '@panelkeeper/protocol';
import { makeSigningKey } from './new-key.ts';
import { publicKeyOf, signingKeyFile } from './update-key.ts';

const file = signingKeyFile();

if (!existsSync(file)) {
  makeSigningKey(file);
  console.log(
    `made ${file}. Back it up somewhere private; never commit it or copy it to the controller.\n`,
  );
}

console.log(`Your update key, for the controller's settings (it is not a secret):

  PK_ARTIFACT_PUBLIC_KEY=${formatPublicKey(publicKeyOf(file))}
`);
