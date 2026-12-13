import { join } from 'node:path';

/**
 * Where the agent reads hardware and keeps its files. Everything is rooted so tests can point it
 * at a temporary directory.
 */
export interface Paths {
  /** `/sys` */
  sys: string;
  /** `/proc` */
  proc: string;
  /** `/dev` */
  dev: string;
  /** `/etc/panelkeeper`: bootstrap.json (enrollment) and device.json (credentials), mode 600. */
  etc: string;
  /**
   * `/var/lib/panelkeeper`: config.json, kiosk.env. Chrome's profile is elsewhere, in
   * `/var/lib/panelkeeper-kiosk/chrome`.
   */
  state: string;
  /** `/opt/panelkeeper`: the software. Read-only for the agent. */
  opt: string;
  /** `/var/lib/panelkeeper-updater`: how the last update went. Read-only for the agent. */
  updater: string;
}

export function pathsFromEnv(env: NodeJS.ProcessEnv = process.env): Paths {
  const root = env.PK_ROOT ?? '/';
  return {
    sys: env.PK_SYS ?? join(root, 'sys'),
    proc: env.PK_PROC ?? join(root, 'proc'),
    dev: env.PK_DEV ?? join(root, 'dev'),
    etc: env.PK_ETC ?? join(root, 'etc/panelkeeper'),
    state: env.PK_STATE ?? join(root, 'var/lib/panelkeeper'),
    opt: env.PK_OPT ?? join(root, 'opt/panelkeeper'),
    updater: env.PK_UPDATER ?? join(root, 'var/lib/panelkeeper-updater'),
  };
}
