// pnpm --filter @panelkeeper/controller hash-password, or hash-password in the controller image
// Asks for the admin password (not shown) and prints its hash for PK_ADMIN_PASSWORD_HASH
// (keeperkit's scrypt hash, the same as `keeperkit password` prints). The password is never an argument, so it stays out of
// shell history and process lists. Without a terminal it reads one line from stdin.
import { hashPassword } from 'keeperkit/auth';
import { MIN_PASSWORD_LENGTH } from '../src/http/auth.ts';
import { askHidden as ask } from './local-config.ts';

if (process.argv.length > 2) {
  console.error('Type the password at the prompt: arguments end up in shell history.');
  process.exit(2);
}
const password = await ask('Admin password (not shown): ');
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
  process.exit(2);
}
if (process.stdin.isTTY && (await ask('Once more: ')) !== password) {
  console.error('The two passwords differ.');
  process.exit(2);
}
const hash = await hashPassword(password);
// The hash has no $ signs, so it goes into an env_file or docker-compose.yml as it is.
console.log(
  `\nFor deploy/controller.env, or under environment: in docker-compose.yml:\nPK_ADMIN_PASSWORD_HASH=${hash}`,
);
