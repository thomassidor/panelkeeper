// Hosting the Android app, and the checksum that provisioning QR codes carry.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeUpdateHeader } from '@panelkeeper/protocol';
import { apkSignatureChecksum } from '../src/apk.ts';
import { startEnv, type TestEnv } from './helpers.ts';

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

describe('hosting the app', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  let env: TestEnv;
  beforeEach(async () => {
    env = await startEnv({ artifactPublicKey: `ed25519:${spki}`, dataDir: dir });
  });
  afterEach(() => env.close());

  const upload = (version: string, data: Buffer, platform: 'linux' | 'android' = 'android') => {
    const digest = createHash('sha256').update(data).digest();
    const header = encodeUpdateHeader({
      panelkeeper: 1,
      platform,
      version,
      size: data.length,
      sha256: digest.toString('hex'),
      signature: sign(null, digest, privateKey).toString('base64'),
    });
    return env.api('/api/v1/artifacts', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(Buffer.concat([header, data])),
    });
  };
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
  const CHECKSUM = 'android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM';

  it('has nothing to offer before an upload, and the QR code says so', async () => {
    expect((await download()).status).toBe(404);
    const { payload, warnings } = await qr();
    expect(payload[CHECKSUM]).toBe('');
    expect(warnings.join()).toContain('No Android app');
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
