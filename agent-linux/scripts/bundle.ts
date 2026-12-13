import { execFileSync } from 'node:child_process';
import { createHash, type KeyObject } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { BASE_VERSION } from '../src/version.ts';
import { NODE } from './node-pin.ts';
import { pemOf } from './update-key.ts';

export { NODE };
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const repo = join(root, '..');
export const dist = join(root, 'dist');
const stage = join(dist, 'stage');
export const tarball = join(dist, 'panelkeeper-agent-linux-x64.tar.gz');

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** `0.2.0-<commit>`, plus `-dirty` with uncommitted changes, so every build is told apart. */
export function buildVersion(): string {
  try {
    const commit = git('rev-parse', '--short=7', 'HEAD').trim();
    const dirty = git('status', '--porcelain').trim() !== '';
    return `${BASE_VERSION}-${commit}${dirty ? '-dirty' : ''}`;
  } catch {
    return BASE_VERSION;
  }
}

/**
 * Bundles the agent into dist/stage/agent.mjs and, with a Node runtime, packs the tarball:
 * agent.mjs, node, VERSION and rootfs/ (the system files from installer-linux, plus
 * /opt/panelkeeper/update-key.pem made from `updateKey`). It is both what the installer puts on a
 * tablet and what an update delivers, so the key a tablet trusts always comes with the release.
 */
export async function bundle(
  version: string,
  updateKey: KeyObject,
  nodeBinary?: string,
): Promise<void> {
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  await build({
    entryPoints: [join(root, 'src/main.ts')],
    outfile: join(stage, 'agent.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    conditions: ['panelkeeper-source'],
    define: { __PK_AGENT_VERSION__: JSON.stringify(version) },
    // ws's optional native helpers; it falls back to JS without them. ONNX Runtime loads its own
    // binary from beside it, so it is copied in whole (onnxRuntime below).
    external: ['bufferutil', 'utf-8-validate', 'onnxruntime-node'],
    // Bundled CommonJS (ws) calls require().
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    legalComments: 'none',
    logLevel: 'warning',
  });
  writeFileSync(join(stage, 'VERSION'), `${version}\n`);
  onnxRuntime();
  mkdirSync(join(stage, 'model'));
  copyFileSync(
    join(repo, 'packages/detect/model/yolox_nano.onnx'),
    join(stage, 'model/yolox_nano.onnx'),
  );
  cpSync(join(repo, 'installer-linux/rootfs'), join(stage, 'rootfs'), { recursive: true });
  // Not in the repository: every installation signs its updates with its own key.
  writeFileSync(join(stage, 'rootfs/opt/panelkeeper/update-key.pem'), pemOf(updateKey));
  console.log(`bundled agent ${version} → ${join(stage, 'agent.mjs')}`);
  if (!nodeBinary) return;

  copyFileSync(nodeBinary, join(stage, 'node'));
  chmodSync(join(stage, 'node'), 0o755);
  // On Windows this is bsdtar, which can't store the executable bit; the installer and the
  // updater set the modes. Relative paths and cwd: GNU tar reads `E:` as a remote host.
  execFileSync(
    'tar',
    [
      '-czf',
      '../panelkeeper-agent-linux-x64.tar.gz',
      'agent.mjs',
      'node',
      'VERSION',
      'rootfs',
    ].concat(['node_modules', 'model']),
    { cwd: stage },
  );
  console.log(`packed ${tarball}`);
}

/**
 * ONNX Runtime and the one package it needs, into stage/node_modules, with only the Linux x64
 * binaries: the package carries every platform's (300 MB).
 */
function onnxRuntime(): void {
  // As Node finds a package: in node_modules here or in a folder above. (Not require.resolve:
  // onnxruntime-common doesn't export its package.json.)
  const from = (name: string, dir: string): string => {
    for (let d = dir; ; d = dirname(d)) {
      const found = join(d, 'node_modules', name);
      if (existsSync(found)) return realpathSync(found);
      if (dirname(d) === d) throw new Error(`${name} not found from ${dir}`);
    }
  };
  const ort = from('onnxruntime-node', join(repo, 'packages/detect'));
  const common = from('onnxruntime-common', ort);
  const to = join(stage, 'node_modules');
  for (const [dir, name] of [
    [ort, 'onnxruntime-node'],
    [common, 'onnxruntime-common'],
  ] as const) {
    cpSync(join(dir, 'package.json'), join(to, name, 'package.json'));
    cpSync(join(dir, 'dist'), join(to, name, 'dist'), { recursive: true });
  }
  cpSync(join(ort, 'bin/napi-v6/linux/x64'), join(to, 'onnxruntime-node/bin/napi-v6/linux/x64'), {
    recursive: true,
  });
}

export type NodePin = { version: string; sha256: string };

/** The linux-x64 build's file name and download address for a Node release. */
export function nodeArchive(pin: NodePin): { file: string; url: string } {
  const file = `node-${pin.version}-linux-x64.tar.gz`;
  return { file, url: `https://nodejs.org/dist/${pin.version}/${file}` };
}

/** The linux-x64 build's version and SHA-256 from a nodejs.org `SHASUMS256.txt`. */
export function nodeFromSums(sums: string): NodePin {
  for (const line of sums.split('\n')) {
    const m = /^([0-9a-f]{64})\s+node-(v\d+\.\d+\.\d+)-linux-x64\.tar\.gz$/.exec(line.trim());
    if (m) return { version: m[2]!, sha256: m[1]! };
  }
  throw new Error('linux-x64 build not found in SHASUMS256.txt');
}

/**
 * Downloads the pinned Node linux-x64 build (once) and checks it against the pinned SHA-256, so
 * every build of a commit bundles the same Node.
 */
export async function fetchNode(): Promise<string> {
  const { file, url } = nodeArchive(NODE);
  const cacheDir = join(dist, 'cache');
  const archive = join(cacheDir, file);
  mkdirSync(cacheDir, { recursive: true });
  if (!existsSync(archive)) {
    console.log(`downloading ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed: ${res.status}`);
    writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  }
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (actual !== NODE.sha256) {
    rmSync(archive);
    throw new Error(`checksum mismatch for ${file}`);
  }
  const dir = file.replace(/\.tar\.gz$/, '');
  execFileSync('tar', ['-xzf', file, `${dir}/bin/node`], { cwd: cacheDir });
  console.log(`using ${file} (sha256 verified)`);
  return join(cacheDir, dir, 'bin/node');
}
