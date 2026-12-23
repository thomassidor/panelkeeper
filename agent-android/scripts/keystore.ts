import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Makes the key that signs the Android app: `keystore`, and the `properties` file with its
 * password that Gradle reads. The callers check that neither exists.
 */
export function makeAndroidKey(keystore: string, properties: string): void {
  mkdirSync(dirname(keystore), { recursive: true });
  const password = randomBytes(24).toString('base64url');
  const keytool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin/keytool') : 'keytool';
  const args = ['-genkeypair', '-keystore', keystore, '-storetype', 'PKCS12'];
  args.push('-alias', 'panelkeeper', '-keyalg', 'RSA', '-keysize', '4096', '-validity', '36500');
  args.push('-dname', 'CN=Panelkeeper', '-storepass:env', 'PK_KEYSTORE_PASSWORD');
  execFileSync(keytool, args, {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, PK_KEYSTORE_PASSWORD: password },
  });
  chmodSync(keystore, 0o600);
  const lines = [
    'storeFile=secrets/release.jks',
    `storePassword=${password}`,
    'keyAlias=panelkeeper',
    `keyPassword=${password}`,
  ];
  writeFileSync(properties, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
}
