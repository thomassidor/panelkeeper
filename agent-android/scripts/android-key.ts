// pnpm android-key
//
// Makes the key that signs the Android app, once, in agent-android/secrets (gitignored), and the
// keystore.properties that Gradle reads. Back both up: Android only updates an app with one that
// is signed with the same key, so without it every tablet needs a factory reset.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAndroidKey } from './keystore.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const keystore = join(root, 'secrets/release.jks');
const properties = join(root, 'keystore.properties');
for (const file of [keystore, properties]) {
  if (existsSync(file)) {
    console.error(`${file} already exists; not replacing it`);
    process.exit(1);
  }
}

makeAndroidKey(keystore, properties);
console.log(`made ${keystore} and ${properties}. Back up both; never commit them.`);
