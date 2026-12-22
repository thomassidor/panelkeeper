import { execFile } from 'node:child_process';
import type { ExecResult } from '@panelkeeper/agent-core';
import { CommandError } from '@panelkeeper/agent-core';
import { EXEC_OUTPUT_MAX_CHARS as MAX_OUTPUT } from '@panelkeeper/protocol';

/** How long a command may take to end after SIGTERM at its timeout, before SIGKILL. */
const KILL_MS = 2_000;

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
    // Node only sends SIGTERM. One that ignores it would hold up every command and config after it.
    let kill: NodeJS.Timeout | undefined = undefined;
    const child = execFile(
      file!,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT * 4,
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
      },
      (err, stdout, stderr) => {
        clearTimeout(kill);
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
        // Node stops a command that writes more than maxBuffer, as it does one that runs too long.
        const tooLoud = err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const killed = tooLoud || (err && 'killed' in err && err.killed);
        const exitCode = err ? (typeof err.code === 'number' ? err.code : null) : 0;
        const note = tooLoud
          ? `\n[stopped: more than ${(MAX_OUTPUT * 4) / 1024} KB of output]`
          : killed
            ? `\n[killed after ${timeoutMs} ms]`
            : '';
        resolve({
          exitCode: killed ? null : exitCode,
          stdout: stdout.slice(-MAX_OUTPUT),
          stderr: `${stderr}${note}`.slice(-MAX_OUTPUT),
        });
      },
    );
    kill = setTimeout(() => child.kill('SIGKILL'), timeoutMs + KILL_MS);
  });
}
