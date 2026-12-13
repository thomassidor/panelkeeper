// pnpm android-key
//
// Makes the key that signs the Android app, once, in agent-android/secrets (gitignored), and the
// keystore.properties that Gradle reads. Back both up: Android only updates an app with one that
// is signed with the same key, so without it every tablet needs a factory reset.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const keystore = join(root, 'secrets/release.jks');
const properties = join(root, 'keystore.properties');
for (const file of [keystore, properties]) {
  if (existsSync(file)) {
    console.error(`${file} already exists; not replacing it`);
    process.exit(1);
  }
}

mkdirSync(dirname(keystore), { recursive: true });
const password = randomBytes(24).toString('base64url');
const keytool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin/keytool') : 'keytool';
const args = ['-genkeypair', '-keystore', keystore, '-storetype', 'PKCS12'];
args.push('-alias', 'panelkeeper', '-keyalg', 'RSA', '-keysize', '4096', '-validity', '36500');
args.push('-dname', 'CN=Panelkeeper', '-storepass:env', 'PK_KEYSTORE_PASSWORD');
execFileSync(keytool, args, {
  stdio: 'inherit',
  env: { ...process.env, PK_KEYSTORE_PASSWORD: password },
});
const lines = [
  'storeFile=secrets/release.jks',
  `storePassword=${password}`,
  'keyAlias=panelkeeper',
  `keyPassword=${password}`,
];
writeFileSync(properties, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
console.log(`made ${keystore} and ${properties}. Back up both; never commit them.`);
