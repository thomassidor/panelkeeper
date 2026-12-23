import { describe, expect, it } from 'vitest';
import { nodeArchive, nodeFromSums } from '../scripts/bundle.ts';
import { NODE } from '../scripts/node-pin.ts';

describe('the bundled Node.js', () => {
  it('is pinned to one Node 24 release and its SHA-256', () => {
    expect(NODE.version).toMatch(/^v24\.\d+\.\d+$/);
    expect(NODE.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(nodeArchive(NODE)).toEqual({
      file: `node-${NODE.version}-linux-x64.tar.gz`,
      url: `https://nodejs.org/dist/${NODE.version}/node-${NODE.version}-linux-x64.tar.gz`,
    });
  });

  it("finds the linux-x64 build in nodejs.org's SHASUMS256.txt", () => {
    const sha = 'ab'.repeat(32);
    const sums = [
      `${'11'.repeat(32)}  node-v24.30.1-darwin-arm64.tar.gz`,
      `${'22'.repeat(32)}  node-v24.30.1-linux-x64.tar.xz`,
      `${sha}  node-v24.30.1-linux-x64.tar.gz`,
      `${'33'.repeat(32)}  node-v24.30.1-linux-arm64.tar.gz`,
      '',
    ].join('\n');
    expect(nodeFromSums(sums)).toEqual({ version: 'v24.30.1', sha256: sha });
    expect(() => nodeFromSums('nothing here')).toThrow(/linux-x64/);
  });
});
