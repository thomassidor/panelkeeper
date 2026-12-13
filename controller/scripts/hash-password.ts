// pnpm --filter @panelkeeper/controller hash-password
// Asks for the admin password (not shown) and prints an argon2id hash for PK_ADMIN_PASSWORD_HASH
// (and the docker-compose-escaped form). The password is never an argument, so it stays out of
// shell history and process lists. Without a terminal it reads one line from stdin.
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { hashSecret } from '../src/crypto.ts';

async function ask(prompt: string): Promise<string> {
  process.stderr.write(prompt);
  const hidden = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({
    input: process.stdin,
    output: hidden,
    terminal: process.stdin.isTTY === true,
  });
  const answer = await rl.question('');
  rl.close();
  process.stderr.write('\n');
  return answer;
}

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
