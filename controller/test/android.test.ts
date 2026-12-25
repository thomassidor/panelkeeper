// Hosting the Android app, and the checksum that provisioning QR codes carry.
import { createHash } from 'node:crypto';
import { get } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apkSignatureChecksum } from '../src/apk.ts';
import { isLocalAddress } from '../src/provisioning.ts';
import { artifactPublicKey, signedUpdate, startEnv, type TestEnv } from './helpers.ts';

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const prefixed = (...parts: Buffer[]) => {
  const data = Buffer.concat(parts);
  return Buffer.concat([u32(data.length), data]);
};
const pair = (id: number, value: Buffer) => Buffer.concat([u64(value.length + 4), u32(id), value]);

/** Laid out like a signed APK, as far as the signing block goes. */
function apk(cert: string, { scheme = 0xf05368c0, comment = '', signed = true } = {}): Buffer {
  const signedData = prefixed(
    prefixed(prefixed(Buffer.from('digest'))),
    prefixed(prefixed(Buffer.from(cert)), prefixed(Buffer.from('another certificate'))),
  );
  const pairs = Buffer.concat([
    pair(0x42726577, Buffer.alloc(40)), // padding, as real ones have
    pair(scheme, prefixed(prefixed(signedData, Buffer.from('signatures')))),
  ]);
  const size = u64(pairs.length + 24);
  const block = Buffer.concat([size, pairs, size, Buffer.from('APK Sig Block 42')]);
  const contents = Buffer.from('zip entries');
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt32LE(contents.length + (signed ? block.length : 0), 16);
  end.writeUInt16LE(comment.length, 20);
  const directory = Buffer.from('central directory');
  return Buffer.concat([
    contents,
    ...(signed ? [block] : []),
    directory,
    end,
    Buffer.from(comment),
  ]);
}
const checksum = (cert: string) => createHash('sha256').update(cert).digest('base64url');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pk-android-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('apkSignatureChecksum', () => {
  const of = (data: Buffer) => {
    const file = join(dir, 'app.apk');
    writeFileSync(file, data);
    return apkSignatureChecksum(file);
  };

  it.each([
    ['v3', apk('cert A')],
    ['v2', apk('cert A', { scheme: 0x7109871a })],
    ['a zip comment', apk('cert A', { comment: 'hello' })],
  ])('finds the first certificate (%s)', async (_what, data) => {
    expect(await of(data)).toBe(checksum('cert A'));
  });

  it.each([
    ['an unsigned APK', apk('cert A', { signed: false })],
    ['an unknown scheme', apk('cert A', { scheme: 1 })],
    ['something else', Buffer.from('agent 0.2.0')],
    ['nothing', Buffer.alloc(0)],
    ['half a file', apk('cert A').subarray(100)],
  ])('refuses %s', async (_what, data) => {
    await expect(of(data)).rejects.toThrow(/APK/);
  });
});

describe('isLocalAddress', () => {
  it.each([
    ['https://192.168.1.20', true],
    ['https://10.1.2.3:8443', true],
    ['https://172.31.0.1', true],
    ['https://172.32.0.1', false],
    ['https://203.0.113.5', false],
    ['https://[fd12:3456::1]', true],
    ['https://[2001:db8::1]', false],
  ])('%s: %s', async (url, local) => {
    expect(await isLocalAddress(url)).toBe(local);
  });

  it('goes by what a name stands for', async () => {
    const lookup =
      (...addresses: string[]) =>
      () =>
        Promise.resolve(addresses);
    const url = 'https://pk.example.com';
    expect(await isLocalAddress(url, lookup('192.168.1.20'))).toBe(true);
    expect(await isLocalAddress(url, lookup('203.0.113.5', '192.168.1.20'))).toBe(true);
    expect(await isLocalAddress(url, lookup('203.0.113.5'))).toBe(false);
  });

  it("doesn't know without an answer, and doesn't wait long for one", async () => {
    const url = 'https://pk.example.com';
    expect(await isLocalAddress(url, () => Promise.reject(new Error('ENOTFOUND')))).toBe(false);
    expect(await isLocalAddress(url, () => new Promise(() => {}), 10)).toBe(false);
  });
});

let env: TestEnv;
const upload = (version: string, data: Buffer, platform: 'linux' | 'android' = 'android') =>
  env.api('/api/v1/artifacts', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: new Uint8Array(signedUpdate(version, { platform }, data)),
  });
const download = () => fetch(`${env.url}/agent/android/provision.apk`);
const qr = async () => {
  const res = await env.api('/api/v1/enrollment-tokens', {
    method: 'POST',
    json: {
      label: 'kitchen',
      platform: 'android',
      wifi: { ssid: 'Example-Panels', password: 'secret' },
    },
  });
  const body = (await res.json()) as {
    androidQr: { payload: Record<string, unknown>; warnings: string[] };
  };
  return body.androidQr;
};

describe('hosting the app', () => {
  beforeEach(async () => {
    env = await startEnv({ artifactPublicKey, dataDir: dir });
  });
  afterEach(() => env.close());

  const CHECKSUM = 'android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM';

  it('has nothing to offer before an upload, and the QR code says so', async () => {
    expect((await download()).status).toBe(404);
    const { payload, warnings } = await qr();
    expect(payload[CHECKSUM]).toBe('');
    expect(warnings.join()).toContain('No Android app');
  });

  it('warns about Android 17 only when the controller is on the home network', async () => {
    expect((await qr()).warnings.join()).not.toContain('Android 17');
    env.c.settings.publicUrl = 'https://192.168.1.20';
    expect((await qr()).warnings.join()).toMatch(/Android 17.* over USB/);
  });

  it('offers the newest app, and its checksum', async () => {
    expect((await upload('0.1.0', apk('cert'))).status).toBe(201);
    expect((await upload('0.2.0', apk('cert', { comment: 'newer' }))).status).toBe(201);
    expect((await upload('0.3.0', Buffer.from('linux'), 'linux')).status).toBe(201);
    const res = await download();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/vnd.android.package-archive');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(apk('cert', { comment: 'newer' }));

    const { payload, warnings } = await qr();
    expect(payload[CHECKSUM]).toBe(checksum('cert'));
    expect(warnings.join()).not.toContain('No Android app');
    const info = (await (await env.api('/api/v1/info')).json()) as Record<string, unknown>;
    expect(info.androidSignatureChecksum).toBe(checksum('cert'));
  });

  it('refuses an unknown Wi-Fi security with a 400, and makes no setup code', async () => {
    const list = async () =>
      ((await (await env.api('/api/v1/enrollment-tokens')).json()) as { tokens: unknown[] }).tokens;
    const before = (await list()).length;
    const res = await env.api('/api/v1/enrollment-tokens', {
      method: 'POST',
      json: {
        label: 'kitchen',
        platform: 'android',
        wifi: { ssid: 'Example-Panels', security: 'WPA3' },
      },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_request');
    expect((await list()).length).toBe(before);
  });

  it('refuses an Android update that is not a signed app', async () => {
    const res = await upload('0.1.0', Buffer.from('not an app'));
    expect(res.status).toBe(400);
    expect((await download()).status).toBe(404);
  });

  // Android would refuse to install it over the one the tablets have.
  it('refuses an app signed by someone else', async () => {
    expect((await upload('0.1.0', apk('cert'))).status).toBe(201);
    expect((await upload('0.2.0', apk('other cert'))).status).toBe(409);
  });

  it('also once every app is deleted, as long as a tablet has one', async () => {
    const first = (await (await upload('0.1.0', apk('cert'))).json()) as { id: string };
    const { token } = env.c.devices.createEnrollmentToken({ label: 'x', platform: 'android' });
    const { deviceId } = env.c.devices.enroll({
      enrollmentToken: token,
      platform: 'android',
      hardware: { manufacturer: null, model: null, serial: null },
      agentVersion: '0.1.0',
    });
    const remove = await env.api(`/api/v1/artifacts/${first.id}`, { method: 'DELETE' });
    expect(remove.status).toBe(204);
    const other = await upload('0.2.0', apk('other cert'));
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: { code: 'other_certificate' } });

    // Without a tablet it would matter to, a new key is fine.
    await env.api(`/api/v1/devices/${deviceId}`, { method: 'DELETE' });
    expect((await upload('0.2.0', apk('other cert'))).status).toBe(201);
  });
});

describe('a tablet that fetches the app', () => {
  const LOCATION = 'android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION';
  const app = apk('cert', { comment: 'x'.repeat(5000) });
  // One controller for all of them: starting one is most of what a test here takes.
  let dataDir: string;
  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'pk-android-'));
    env = await startEnv({ artifactPublicKey, dataDir });
    expect((await upload('0.1.0', app)).status).toBe(201);
  });
  afterAll(async () => {
    await env.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Where the newest QR code sends its tablet, at the address the test can reach. */
  const location = async () => {
    const url = new URL(String((await qr()).payload[LOCATION]));
    return `${env.url}${url.pathname}${url.search}`;
  };
  const newest = async () => {
    const res = await env.api('/api/v1/enrollment-tokens');
    const { tokens } = (await res.json()) as {
      tokens: { id: string; appDownload: { status: string; at: string } | null }[];
    };
    return tokens[0]!;
  };

  it('is told apart by its setup code', async () => {
    await qr();
    const other = await newest();
    const url = await location();
    expect((await newest()).appDownload).toBeNull();

    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(app);
    await expect.poll(async () => (await newest()).appDownload).toMatchObject({ status: 'done' });
    const { tokens } = (await (await env.api('/api/v1/enrollment-tokens')).json()) as {
      tokens: { id: string; appDownload: unknown }[];
    };
    expect(tokens.find((t) => t.id === other.id)!.appDownload).toBeNull();
  });

  it('gets the app without a setup code, or with an unknown one, too', async () => {
    await qr();
    for (const query of ['', '?setup=999', '?setup=x', '?setup=1&setup=2'])
      expect((await fetch(`${env.url}/agent/android/provision.apk${query}`)).status).toBe(200);
    expect((await newest()).appDownload).toBeNull();
  });

  it('does not count one that only asks for the headers', async () => {
    const res = await fetch(await location(), { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect((await newest()).appDownload).toBeNull();
  });

  // Android gives up on a download that breaks off, unless it had an ETag to go on with.
  it('can go on where the download broke off', async () => {
    const url = await location();
    const etag = (await fetch(url)).headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    const res = await fetch(url, { headers: { range: 'bytes=100-', 'if-match': etag } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes 100-${app.length - 1}/${app.length}`);
    expect(res.headers.get('content-length')).toBe(String(app.length - 100));
    expect(Buffer.from(await res.arrayBuffer())).toEqual(app.subarray(100));
  });

  it('does not go on with another app, or past the end', async () => {
    const url = await location();
    const status = async (headers: Record<string, string>) =>
      (await fetch(url, { headers })).status;
    expect(await status({ range: 'bytes=100-', 'if-match': '"other"' })).toBe(412);
    expect(await status({ range: `bytes=${app.length}-` })).toBe(416);
    // Ranges Android doesn't ask for get the whole app, which HTTP allows.
    expect(await status({ range: 'bytes=0-9' })).toBe(200);
    expect(await status({ range: 'bytes=-9' })).toBe(200);
  });

  // Last, as it uploads another app.
  it('says when the download broke off', async () => {
    // More than fits in the sockets' buffers, so it can't be done when the tablet hangs up.
    const big = apk('cert', { comment: 'y' });
    const large = Buffer.concat([Buffer.alloc(32 * 1024 * 1024), big]);
    large.writeUInt32LE(
      large.length - big.length + big.readUInt32LE(big.length - 7),
      large.length - 7,
    );
    expect((await upload('0.2.0', large)).status).toBe(201);
    const url = await location();
    await new Promise<void>((resolve, reject) => {
      get(url, (res) =>
        res.once('data', () => {
          res.destroy();
          resolve();
        }),
      ).on('error', reject);
    });
    await expect.poll(async () => (await newest()).appDownload).toMatchObject({ status: 'broken' });
  });
});
