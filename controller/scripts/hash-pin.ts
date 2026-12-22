// pnpm --filter @panelkeeper/controller hash-pin
// Prints the hash of a maintenance PIN, for `android.maintenancePin` in a tablet's config.
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

const rl = createInterface({ input: process.stdin, output: process.stderr });
const pin = process.argv[2] ?? (await rl.question('Maintenance PIN: '));
rl.close();
// The tablet's PIN pad takes no more than 12.
if (!/^\d{6,12}$/.test(pin)) {
  console.error('Use 6 to 12 digits.');
  process.exit(2);
}
const iterations = 600_000;
const salt = randomBytes(16);
const hash = pbkdf2Sync(pin, salt, iterations, 32, 'sha256');
console.log(`pbkdf2:${iterations}:${salt.toString('base64')}:${hash.toString('base64')}`);
