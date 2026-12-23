// docker compose exec panelkeeper forget-update-key
//
// For a lost signing key (docs/updates.md, "If you lose a key"): forgets the public key the first
// tablet command set, so that the next command makes and sets a new one. Linux tablets keep
// trusting the lost one until they are installed again.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

if (process.env.PK_ARTIFACT_PUBLIC_KEY) {
  console.error(
    'The update key comes from PK_ARTIFACT_PUBLIC_KEY: remove that line from the settings and run `docker compose up -d` first.',
  );
  process.exit(2);
}
const db = new DatabaseSync(join(process.env.PK_DATA_DIR ?? '/data', 'panelkeeper.db'));
db.exec("DELETE FROM settings WHERE key = 'updateKey'");
db.close();
console.log(
  'The update key is forgotten. The next command from the admin page makes a new one: run it in an empty folder, and back up the keys it makes.',
);
