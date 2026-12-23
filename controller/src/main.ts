import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildController } from './app.ts';
import { settingsFromEnv, type Settings } from './settings.ts';

/** Ends with what is wrong, a line for each, instead of a stack trace. */
function stop(message: string): never {
  for (const line of message.split('\n')) console.error(`panelkeeper: ${line}`);
  process.exit(2);
}

function readSettings(): Settings {
  try {
    return settingsFromEnv();
  } catch (err) {
    return stop((err as Error).message);
  }
}

/** The usual first mistake: Docker made the data folder, so root owns it. */
function checkDataDir(dir: string): void {
  if (dir === ':memory:') return;
  try {
    mkdirSync(dir, { recursive: true });
    for (const path of [dir, join(dir, 'panelkeeper.db')])
      if (existsSync(path)) accessSync(path, constants.R_OK | constants.W_OK);
  } catch (err) {
    stop(
      `can't write to the data folder ${dir} (${(err as NodeJS.ErrnoException).code}).\n` +
        `The controller runs as user ${process.getuid?.() ?? '?'}. With the compose files, run this next to docker-compose.yml: sudo chown -R 1000:1000 data`,
    );
  }
}

const settings = readSettings();
checkDataDir(settings.dataDir);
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

const { auth } = controller;
if (settings.adminPasswordHash && !auth.passwordInSettings) {
  controller.app.log.warn(
    'PK_ADMIN_PASSWORD_HASH is not a password hash, so it is ignored: remove the line, or make a hash with `hash-password` (deploy/README.md)',
  );
} else if (auth.legacyHash) {
  controller.app.log.warn(
    'PK_ADMIN_PASSWORD_HASH is an argon2 hash, which a later release stops reading: make a new one with `hash-password` (deploy/README.md)',
  );
}
if (auth.setupCode) {
  // Not a JSON line like the rest of the log: a person looks for this one.
  console.log(`
============================================================
  Panelkeeper is running. To choose the admin password:

    1. open   ${settings.publicUrl}
    2. enter  ${auth.setupCode}

  The code works once, until the controller restarts.
============================================================
`);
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
