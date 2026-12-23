import type { KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { formatPublicKey, parsePublicKey } from '@panelkeeper/protocol';
import { makeAndroidKey } from '../../../agent-android/scripts/keystore.ts';
import { makeSigningKey } from '../../../agent-linux/scripts/new-key.ts';
import { publicKeyOf, sameKey } from '../../../agent-linux/scripts/update-key.ts';
import { Problem } from './problem.ts';

/** The folder with the keys, in the folder the command runs in. */
export const KEYS = 'panelkeeper-keys';

const ELSEWHERE = `Run the command in the folder where you ran the first one: it has the folder ${KEYS}. If the keys are lost, see https://github.com/thomassidor/panelkeeper/blob/main/docs/updates.md#if-you-lose-a-key`;

/**
 * Your keys: the one that signs updates, and the Android app's. They have the file names they have
 * in a checkout. A missing one is made, unless the controller knows one already: tablets take
 * nothing signed with another.
 */
export class Keys {
  readonly dir: string;
  /** Files made in this run, to back up. */
  readonly made: string[] = [];

  constructor(work: string) {
    this.dir = join(work, KEYS);
  }

  /** The file of the key that signs updates, and its public half. `trusted`: the controller's. */
  signing(trusted: string | null): { file: string; publicKey: KeyObject } {
    const file = join(this.dir, 'signing.key');
    if (!existsSync(file)) {
      if (trusted)
        throw new Problem(
          `The controller already trusts an update key, and it isn’t here. ${ELSEWHERE}`,
        );
      makeSigningKey(file);
      this.made.push(file);
    }
    const publicKey = publicKeyOf(file);
    const known = trusted && parsePublicKey(trusted);
    if (known && !sameKey(known, publicKey))
      throw new Problem(
        `The controller trusts another update key than the one here (${formatPublicKey(publicKey)}). ${ELSEWHERE}`,
      );
    return { file, publicKey };
  }

  /** The Android app's keystore and its password. `certificate`: that of the app tablets know. */
  android(certificate: string | null): { keystore: string; password: string; alias: string } {
    const keystore = join(this.dir, 'release.jks');
    const properties = join(this.dir, 'keystore.properties');
    if (!existsSync(keystore) && !existsSync(properties)) {
      if (certificate)
        throw new Problem(
          `The controller already has an Android app, and the key it is signed with isn’t here. ${ELSEWHERE}`,
        );
      makeAndroidKey(keystore, properties);
      this.made.push(keystore, properties);
    }
    for (const file of [keystore, properties])
      if (!existsSync(file)) throw new Problem(`${file} is missing. ${ELSEWHERE}`);
    const { storePassword, keyAlias } = parseEnv(readFileSync(properties, 'utf8'));
    if (!storePassword || !keyAlias)
      throw new Problem(`${properties} has no storePassword or keyAlias.`);
    return { keystore, password: storePassword, alias: keyAlias };
  }
}
