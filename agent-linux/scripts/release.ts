// pnpm release:linux [--allow-dirty] [--node <path>]
//
// Builds the Linux agent and signs it with secrets/signing.key (pnpm signing-key; PK_SIGNING_KEY
// puts it elsewhere), as agent-linux/dist/panelkeeper-linux-<version>.pkupdate. Upload that file
// on the Updates page.
//
// --artifact <file> [--version <v>] [--out <file>] signs an existing tarball instead (test-vm.sh),
// as the version in its VERSION file; --version, if given, must be the same.
// Either way the release must carry the public half of the signing key: a tablet replaces the key
// it trusts with the one in the release it installs.
import { createPublicKey, type KeyObject } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { artifactVersion, fileInTarball } from './artifact.ts';
import { buildVersion, bundle, dist, fetchNode, tarball } from './bundle.ts';
import { writeUpdateFile } from './sign.ts';
import { publicKeyOf, sameKey, signingKeyFile } from './update-key.ts';

const { values } = parseArgs({
  options: {
    'allow-dirty': { type: 'boolean' },
    node: { type: 'string' },
    artifact: { type: 'string' },
    version: { type: 'string' },
    out: { type: 'string' },
  },
});
const fail = (msg: string): never => {
  console.error(`release: ${msg}`);
  process.exit(1);
};

const keyFile = signingKeyFile();
if (!existsSync(keyFile)) fail(`no signing key at ${keyFile}; make one with: pnpm signing-key`);
const key = publicKeyOf(keyFile);

let version: string;
if (values.artifact) {
  try {
    version = artifactVersion(values.artifact, values.version);
  } catch (err) {
    version = fail((err as Error).message);
  }
} else {
  version = values.version ?? buildVersion();
  if (version.endsWith('-dirty')) {
    if (!values['allow-dirty'])
      fail('there are uncommitted changes; commit them, or pass --allow-dirty');
    // Or the next such build would look like one the tablet already has.
    version += `-${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}`;
  }
  await bundle(version, key, values.node ?? (await fetchNode()));
}
const artifact = values.artifact ?? tarball;

/** The key the release would leave on tablets. */
function bundledKey(): KeyObject {
  try {
    return createPublicKey(fileInTarball(artifact, 'rootfs/opt/panelkeeper/update-key.pem') ?? '');
  } catch {
    return fail(`${artifact} has no readable rootfs/opt/panelkeeper/update-key.pem`);
  }
}
if (!sameKey(bundledKey(), key)) {
  fail(
    `${artifact} carries another update key than ${keyFile}. Tablets would then refuse every ` +
      'later update signed with this key; build it with the same key it is signed with.',
  );
}

const out = values.out ?? join(dist, `panelkeeper-linux-${version}.pkupdate`);
writeUpdateFile({ artifact, platform: 'linux', version, keyFile, out });
console.log(`signed ${out}`);
