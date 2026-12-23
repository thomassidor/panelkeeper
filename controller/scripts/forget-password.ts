// docker compose exec panelkeeper forget-password
//
// For a forgotten admin password that was chosen in the browser: forgets it, so that the next start
// of the controller shows a one-time code in its log to choose a new one with. Whoever can run this
// can read the database anyway.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { isPasswordHash } from '../src/http/auth.ts';

if (isPasswordHash(process.env.PK_ADMIN_PASSWORD_HASH ?? '')) {
  console.error(
    'The admin password comes from PK_ADMIN_PASSWORD_HASH: remove that line from the settings and run `docker compose up -d` to choose one in the browser.',
  );
  process.exit(2);
}
const db = new DatabaseSync(join(process.env.PK_DATA_DIR ?? '/data', 'panelkeeper.db'));
db.exec("DELETE FROM settings WHERE key = 'adminPasswordHash'");
db.close();
console.log(
  'The admin password is forgotten. Now run `docker compose restart panelkeeper`, and read the one-time code with `docker compose logs panelkeeper`.',
);
