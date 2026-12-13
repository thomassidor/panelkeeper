import { execFile } from 'node:child_process';
import type { ExecResult } from '@panelkeeper/agent-core';
import { CommandError } from '@panelkeeper/agent-core';

const MAX_OUTPUT = 64 * 1024;

/**
 * `system.exec`: runs argv directly (no shell) as the agent's own user. `asRoot` goes through
 * `sudo -n`, which only works if the owner installed /etc/sudoers.d/panelkeeper-exec by hand (see
 * docs/04-agent-linux.md, Decisions); the installer doesn't.
 */
export function runCommand(
  argv: string[],
  timeoutMs: number,
  asRoot: boolean,
): Promise<ExecResult> {
  const [file, ...args] = asRoot ? ['sudo', '-n', '--', ...argv] : argv;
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
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new CommandError('invalid_params', `command not found: ${argv[0]}`));
          return;
        }
        if (asRoot && /sudo: a (password|terminal) is required/.test(stderr)) {
          reject(new CommandError('forbidden', 'execAsRoot needs /etc/sudoers.d/panelkeeper-exec'));
          return;
        }
        const killed = err && 'killed' in err && err.killed;
        const exitCode = err ? (typeof err.code === 'number' ? err.code : null) : 0;
        resolve({
          exitCode: killed ? null : exitCode,
          stdout: stdout.slice(-MAX_OUTPUT),
          stderr: (killed ? `${stderr}\n[killed after ${timeoutMs} ms]` : stderr).slice(
            -MAX_OUTPUT,
          ),
        });
      },
    );
  });
}
