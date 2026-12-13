// pnpm --filter @panelkeeper/agent-linux build [--fetch-node | --node <path>]
//
// Bundles the agent into dist/stage/agent.mjs. With a Node runtime it also packs
// dist/panelkeeper-agent-linux-x64.tar.gz, which the installer copies onto the tablet (it needs
// no Node from the internet). Tablets installed from it trust updates signed with
// secrets/signing.key (`pnpm signing-key`; PK_SIGNING_KEY puts it elsewhere), or with the key in
// PK_UPDATE_PUBLIC_KEY.
//   --fetch-node   download the official Node 24 linux-x64 build and check its SHA-256
//   --node <path>  use a node binary you already have (must be linux-x64)
import { parseArgs } from 'node:util';
import { buildVersion, bundle, fetchNode } from './bundle.ts';
import { updatePublicKey } from './update-key.ts';

const { values } = parseArgs({
  options: { 'fetch-node': { type: 'boolean' }, node: { type: 'string' } },
});
let key;
try {
  key = updatePublicKey();
} catch (err) {
  console.error(`build: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const node = values['fetch-node'] ? await fetchNode() : values.node;
await bundle(buildVersion(), key, node);
if (!node) console.log('No Node runtime given (--fetch-node or --node <path>); no tarball.');
