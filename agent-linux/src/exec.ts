import { execFile } from 'node:child_process';
import type { ExecResult } from '@panelkeeper/agent-core';
import { CommandError } from '@panelkeeper/agent-core';

const MAX_OUTPUT = 64 * 1024;

/**
 * What runs for `system.exec`. As the agent's own user: argv itself. As root: `sudo -n
 * systemd-run …`, so the command runs in a unit of its own, outside the agent's sandbox, where
 * `ProtectSystem=full` makes /usr, /boot and /etc read-only even for root (docs/04-agent-linux.md,
 * Decision 29). systemd stops it after the timeout too, as killing sudo wouldn't.
 */
export function execArgv(argv: string[], timeoutMs: number, asRoot: boolean): string[] {
  if (!asRoot) return argv;
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return [
    'sudo',
    '-n',
    '--',
    '/usr/bin/systemd-run',
    '--wait',
    '--pipe',
    '--quiet',
    '--collect',
    `--property=RuntimeMaxSec=${seconds}`,
    '--',
    ...argv,
  ];
}

/**
 * `system.exec`: runs argv directly (no shell) as the agent's own user. `asRoot` goes through
 * `sudo -n` and systemd-run, which only works if the owner installed
 * /etc/sudoers.d/panelkeeper-exec by hand (see docs/04-agent-linux.md, Decisions 7 and 29); the
 * installer doesn't.
 */
export function runCommand(
  argv: string[],
  timeoutMs: number,
  asRoot: boolean,
): Promise<ExecResult> {
  const [file, ...args] = execArgv(argv, timeoutMs, asRoot);
  return new Promise((resolve, reject) => {
    execFile(
      file!,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT * 4,
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
      },
      (err, stdout, stderr) => {
        if (
          err &&
          ((err as NodeJS.ErrnoException).code === 'ENOENT' ||
            (asRoot && /^Failed to find executable /.test(stderr)))
        ) {
          reject(new CommandError('invalid_params', `command not found: ${argv[0]}`));
          return;
        }
        if (asRoot && /sudo: a (password|terminal) is required/.test(stderr)) {
          reject(new CommandError('forbidden', 'execAsRoot needs /etc/sudoers.d/panelkeeper-exec'));
          return;
        }
        // Node kills the command, and says `killed`, for too much output as well as for time.
        const tooMuch =
          (err as { code?: unknown } | null)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const killed = err && 'killed' in err && err.killed;
        const exitCode = err ? (typeof err.code === 'number' ? err.code : null) : 0;
        const why = tooMuch
          ? `\n[stopped: more than ${MAX_OUTPUT * 4} bytes of output]`
          : killed
            ? `\n[killed after ${timeoutMs} ms]`
            : '';
        resolve({
          exitCode: killed || tooMuch ? null : exitCode,
          stdout: stdout.slice(-MAX_OUTPUT),
          stderr: `${stderr}${why}`.slice(-MAX_OUTPUT),
        });
      },
    );
  });
}
