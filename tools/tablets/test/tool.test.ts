import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPublicKey } from '@panelkeeper/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startEnv, type TestEnv } from '../../../controller/test/helpers.ts';
import type { Question } from '../src/ask.ts';
import { KEYS, Keys } from '../src/keys.ts';
import { run } from '../src/run.ts';
import { askSettings, envFile, hostName, isoPin, ubuntuIso } from '../src/stick.ts';

const installer = fileURLToPath(new URL('../../../installer-linux', import.meta.url));
let dir: string;
let work: string;
let env: TestEnv | undefined;
const said: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pk-tool-'));
  work = join(dir, 'work');
  mkdirSync(work);
  said.length = 0;
  vi.spyOn(console, 'log').mockImplementation((line: string) => void said.push(line));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await env?.close();
  env = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** A bundled agent as the image has it, but tiny. */
function softwareFolder(): string {
  const stage = join(dir, 'software/linux');
  for (const d of ['rootfs/opt/panelkeeper', 'node_modules', 'model'])
    mkdirSync(join(stage, d), { recursive: true });
  writeFileSync(join(stage, 'agent.mjs'), 'agent');
  writeFileSync(join(stage, 'node'), 'node');
  writeFileSync(join(stage, 'VERSION'), '0.5.0-1a2b3c4\n');
  return dirname(stage);
}

describe('signing the software', () => {
  const code = async (platforms = ['linux']) => {
    const res = await env!.api('/api/v1/tool-codes', {
      ...(await env!.admin()),
      method: 'POST',
      json: { job: 'software', platforms },
    });
    return ((await res.json()) as { token: string }).token;
  };
  const start = async () => run({ url: env!.url, code: await code(), work, software, installer });
  let software: string;
  beforeEach(() => {
    software = softwareFolder();
  });

  it('makes the keys once, and uploads what tablets and controller accept', async () => {
    env = await startEnv({ artifactPublicKey: '' });
    await start();
    expect(readdirSync(join(work, KEYS))).toEqual(['signing.key']);
    expect(said.join('\n')).toContain('BACK UP the folder');
    expect(env.c.store.listArtifacts()).toMatchObject([
      { platform: 'linux', version: '0.5.0-1a2b3c4' },
    ]);
    // The tablets trust the key the update is signed with.
    const [artifact] = env.c.store.listArtifacts();
    const pem = execFileSync('tar', [
      '-xzOf',
      env.c.artifacts.path(artifact!),
      'rootfs/opt/panelkeeper/update-key.pem',
    ]);
    expect(formatPublicKey(createPublicKey(pem))).toBe(env.c.artifacts.updateKey);

    // Again, as for an update: the same key, and nothing new to back up.
    said.length = 0;
    await start();
    expect(said.join('\n')).toContain('was there already');
    expect(said.join('\n')).not.toContain('BACK UP');
  });

  it('makes no second key when the first is in another folder', async () => {
    env = await startEnv({ artifactPublicKey: '' });
    await start();
    const other = join(dir, 'other');
    mkdirSync(other);
    await expect(
      run({ url: env.url, code: await code(), work: other, software, installer }),
    ).rejects.toThrow(/isn’t here.*folder where you ran the first one/);
    expect(existsSync(join(other, KEYS))).toBe(false);
  });

  it('says why it can’t start', async () => {
    env = await startEnv();
    const opts = { code: 'pk_tool_x', work, software, installer };
    await expect(run({ ...opts, url: env.url })).rejects.toThrow(
      /used already or is over a day old/,
    );
    await expect(run({ ...opts, url: 'http://127.0.0.1:59999' })).rejects.toThrow(
      /Can’t reach .*Is the controller running/,
    );
    expect(existsSync(join(work, KEYS))).toBe(false);
  });
});

describe('keys', () => {
  it('refuses the wrong one', () => {
    const keys = new Keys(work);
    keys.signing(null);
    const other = formatPublicKey(generateKeyPairSync('ed25519').publicKey);
    expect(() => keys.signing(other)).toThrow(/another update key/);
    expect(() => keys.android('certificate')).toThrow(/isn’t here/);
  });
});

describe('a stick', () => {
  const answers = (...given: string[]) => {
    const asked: string[] = [];
    return {
      asked,
      ask: ({ text, otherwise, wrong }: Question) => {
        for (;;) {
          asked.push(text);
          const answer = given.shift()! || otherwise!;
          if (!wrong?.(answer)) return Promise.resolve(answer);
        }
      },
    };
  };

  it('asks for the Wi-Fi, and again after a wrong answer', async () => {
    const asker = answers('Home', 'short', 'long enough', 'de', '', '', '');
    expect(await askSettings(asker, 'Europe/Berlin')).toEqual({
      PK_WIFI_SSID: 'Home',
      PK_WIFI_PSK: 'long enough',
      PK_WIFI_COUNTRY: 'DE',
      PK_TIMEZONE: 'Europe/Berlin',
      PK_KEYBOARD: 'us',
      PK_SSH: 'off',
      PK_ADMIN_USER: 'pkadmin',
    });
  });

  it('leaves the Wi-Fi out for a cable, and turns SSH on with a key', async () => {
    const settings = await askSettings(answers('', '', 'dk', 'ssh-ed25519 AAAAC3Nz me'), 'UTC');
    expect(settings).toMatchObject({
      PK_SSH: 'on',
      PK_ADMIN_SSH_PUBKEY: 'ssh-ed25519 AAAAC3Nz me',
    });
    expect(settings).not.toHaveProperty('PK_WIFI_SSID');
  });

  it('makes host names build.sh takes', () => {
    expect(hostName('Kitchen (left)')).toBe('panel-kitchen-left');
    expect(hostName('Café – 1. Stock')).toBe('panel-cafe-1-stock');
    expect(hostName('居間')).toBe('panel');
    expect(hostName('x'.repeat(64))).toHaveLength(40);
  });

  it.skipIf(process.platform === 'win32')('writes settings that build.sh accepts', () => {
    const file = join(dir, 'tablet.env');
    const check = (over: Record<string, string>) => {
      const settings = {
        PK_HOSTNAME: 'panel-hall',
        PK_DEVICE_NAME: 'Hall "left"',
        PK_WIFI_SSID: 'My $SSID #1',
        PK_WIFI_PSK: `a"b #c'd \`x\``,
        PK_WIFI_COUNTRY: 'DE',
        PK_ADMIN_USER: 'pkadmin',
        PK_SSH: 'off',
        PK_CONTROLLER_URL: 'https://pk.test',
        PK_ENROLLMENT_TOKEN: 'pk_enr_abc',
        PK_TIMEZONE: 'Etc/UTC',
        PK_KEYBOARD: 'us',
        PK_AGENT_TARBALL: '/nonexistent',
        ...over,
      };
      writeFileSync(file, envFile(settings));
      try {
        execFileSync(
          'bash',
          [join(installer, 'build.sh'), '--cidata', '--env', file, '--out', dir],
          {
            stdio: 'pipe',
          },
        );
      } catch (err) {
        return String((err as { stderr: Buffer }).stderr);
      }
      return '';
    };
    expect(check({})).toContain('no agent tarball at /nonexistent'); // past every check
    expect(check({ PK_KEYBOARD: 'x" # y' })).toContain(`PK_KEYBOARD 'x" # y'`); // read back whole
  });

  it('downloads Ubuntu once, and refuses another file under its name', async () => {
    const iso = Buffer.from('an ISO');
    let downloads = 0;
    const site = createServer((_req, res) => {
      downloads++;
      res.end(iso);
    }).listen(0, '127.0.0.1');
    await once(site, 'listening');
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    const pin = (data: Buffer) =>
      `${createHash('sha256').update(data).digest('hex')} *ubuntu-test.iso\n`;
    try {
      await expect(ubuntuIso(work, pin(Buffer.from('other')), url)).rejects.toThrow(/damaged/);
      expect(readdirSync(work)).toEqual([]);
      const file = await ubuntuIso(work, pin(iso), url);
      expect(readFileSync(file)).toEqual(iso);
      await ubuntuIso(work, pin(iso), url);
      expect(downloads).toBe(2);
      writeFileSync(file, 'half');
      await expect(ubuntuIso(work, pin(iso), url)).rejects.toThrow(/delete it/);
    } finally {
      site.close();
    }
  });

  it('pins the ISO that releases are tested with', () => {
    expect(isoPin(installer)).toMatch(
      /^[0-9a-f]{64} \*ubuntu-24\.04\.\d+-live-server-amd64\.iso\n$/,
    );
  });
});
