/**
 * Pins the Linux agent's bundled Node.js to the newest Node 24 release: reads its SHA-256 from
 * nodejs.org and rewrites scripts/node-pin.ts. Review and commit the change like any update.
 *
 *   pnpm --filter @panelkeeper/agent-linux update-node
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { nodeFromSums } from './bundle.ts';
import { NODE } from './node-pin.ts';

const res = await fetch('https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt');
if (!res.ok) throw new Error(`fetching SHASUMS256.txt failed: ${res.status}`);
const latest = nodeFromSums(await res.text());
if (latest.version === NODE.version) {
  console.log(`Node ${NODE.version} is the newest Node 24 release already`);
} else {
  const path = new URL('./node-pin.ts', import.meta.url);
  const text = readFileSync(path, 'utf8')
    .replace(/version: '[^']*'/, `version: '${latest.version}'`)
    .replace(/sha256: '[^']*'/, `sha256: '${latest.sha256}'`);
  writeFileSync(path, text);
  console.log(`Node ${NODE.version} → ${latest.version}: commit scripts/node-pin.ts`);
}
