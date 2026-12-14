// pnpm --filter @panelkeeper/controller hash-password
// Asks for the admin password (not shown) and prints an argon2id hash for PK_ADMIN_PASSWORD_HASH
// (and the docker-compose-escaped form). The password is never an argument, so it stays out of
// shell history and process lists. Without a terminal it reads one line from stdin.
import { hashSecret } from '../src/crypto.ts';
import { askHidden as ask } from './local-config.ts';

if (process.argv.length > 2) {
  console.error('Type the password at the prompt: arguments end up in shell history.');
  process.exit(2);
}
const password = await ask('Admin password (not shown): ');
if (password.length < 10) {
  console.error('Use at least 10 characters.');
  process.exit(2);
}
if (process.stdin.isTTY && (await ask('Once more: ')) !== password) {
  console.error('The two passwords differ.');
  process.exit(2);
}
const hash = await hashSecret(password);
// Single quotes stop Docker Compose from expanding the $ signs in an env_file.
console.log(`\nFor deploy/controller.env:\nPK_ADMIN_PASSWORD_HASH='${hash}'`);
console.log(
  '\nOr directly under environment: in docker-compose.yml, where every $ must be doubled:',
);
console.log(`PK_ADMIN_PASSWORD_HASH: '${hash.replaceAll('$', '$$$$')}'`);
