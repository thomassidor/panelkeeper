// The tablet tool, in its own image. The admin page shows the command, with a one-time code:
//
//   docker run --rm -it -v "${PWD}:/work" ghcr.io/thomassidor/panelkeeper:<version>-tablets \
//     https://panelkeeper.example.com pk_tool_…
//
// It signs the tablets' software with keys it makes in /work/panelkeeper-keys, and uploads it; or it
// builds the USB installer of a Linux tablet. The keys never leave that folder.
import { existsSync } from 'node:fs';
import { Problem } from './problem.ts';
import { run } from './run.ts';

const [url, code, ...rest] = process.argv.slice(2);
const work = process.env.PK_WORK ?? '/work';
try {
  if (!url || !/^https?:\/\//.test(url) || !code?.startsWith('pk_tool_') || rest.length)
    throw new Problem(
      'Copy the whole command from the admin page: Panels → Add a panel, or Updates.',
    );
  if (!existsSync(work))
    throw new Problem('There is no folder to work in. The command needs -v "${PWD}:/work".');
  await run({
    url,
    code,
    work,
    software: process.env.PK_SOFTWARE ?? '/app/software',
    installer: process.env.PK_INSTALLER ?? '/app/installer-linux',
  });
} catch (err) {
  if (!(err instanceof Problem)) throw err;
  console.error(`\n${err.message}`);
  process.exit(1);
}
