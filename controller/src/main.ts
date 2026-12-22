import { join } from 'node:path';
import { buildController } from './app.ts';
import { settingsFromEnv } from './settings.ts';

let settings;
try {
  settings = settingsFromEnv();
} catch (err) {
  console.error(`panelkeeper: ${(err as Error).message}`);
  process.exit(2);
}
const controller = buildController(settings);
await controller.listen();
// A consistent daily database snapshot for a file backup to pick up (see deploy/README.md).
const backup = () => {
  try {
    const file = controller.store.backup(join(settings.dataDir, 'backups'));
    controller.app.log.info({ file }, 'database backup written');
  } catch (err) {
    controller.app.log.error({ err }, 'database backup failed');
  }
};
backup();
setInterval(backup, 24 * 3_600_000).unref();

if (!settings.adminPasswordHash) {
  controller.app.log.warn('PK_ADMIN_PASSWORD_HASH is not set: the admin UI login is disabled');
} else if (controller.auth.legacyHash) {
  controller.app.log.warn(
    'PK_ADMIN_PASSWORD_HASH is an argon2 hash, which a later release stops reading: make a new one with `pnpm --filter @panelkeeper/controller hash-password` (deploy/README.md)',
  );
}

const shutdown = (signal: string) => {
  controller.app.log.info(`${signal}: shutting down`);
  controller.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
