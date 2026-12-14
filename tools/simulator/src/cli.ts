// pnpm sim --count 3 --controller http://localhost:8470 --enroll pk_enr_…
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CloseCode, type Platform } from '@panelkeeper/protocol';
import { CredentialsStore } from './credentials-store.ts';
import { FakeAgent, type Credentials } from './fake-agent.ts';

const USAGE = `Usage: pnpm sim --controller <url> [options]

Spawns fake Panelkeeper agents that speak the real protocol.

Options:
  --controller <url>     Controller base URL, e.g. http://localhost:8470 (required)
  --count <n>            Number of devices (default 1)
  --enroll <token>       Enrollment token for devices without saved credentials. Repeat it to
                         give each device its own token; the last one is reused if there are
                         fewer tokens than devices (needs a multi-use token).
  --platform <p>         linux | android | mixed (default mixed: alternating)
  --name-prefix <s>      Device names are <prefix>-1, <prefix>-2, … (default "sim")
  --screen <WxH>         Simulated display size (default 1280x800)
  --no-camera            Don't report a camera
  --touch-interval <s>   Simulate a touch roughly every <s> seconds, 0 = never (default 60)
  --state-file <path>    Where credentials are saved (default .sim-state.json)
  --fresh                Ignore saved credentials and enroll again
  -h, --help             Show this help
`;

const { values } = parseArgs({
  options: {
    controller: { type: 'string' },
    count: { type: 'string', default: '1' },
    enroll: { type: 'string', multiple: true, default: [] },
    platform: { type: 'string', default: 'mixed' },
    'name-prefix': { type: 'string', default: 'sim' },
    screen: { type: 'string', default: '1280x800' },
    'no-camera': { type: 'boolean', default: false },
    'touch-interval': { type: 'string', default: '60' },
    'state-file': { type: 'string', default: '.sim-state.json' },
    fresh: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

function fail(msg: string): never {
  console.error(`error: ${msg}\n\n${USAGE}`);
  process.exit(2);
}

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
const controller = values.controller ?? fail('--controller is required');
const count = Number(values.count);
if (!Number.isInteger(count) || count < 1 || count > 100) fail('--count must be 1–100');
const platformArg = values.platform;
if (!['linux', 'android', 'mixed'].includes(platformArg))
  fail('--platform must be linux, android or mixed');
const screen = /^(\d+)x(\d+)$/.exec(values.screen) ?? fail('--screen must look like 1280x800');
const touchIntervalS = Number(values['touch-interval']);
const tokens = values.enroll;

const store = new CredentialsStore(resolve(values['state-file']));
const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);

const agents: FakeAgent[] = [];
for (let i = 1; i <= count; i++) {
  const platform: Platform =
    platformArg === 'mixed' ? (i % 2 === 1 ? 'linux' : 'android') : (platformArg as Platform);
  const saved = values.fresh ? undefined : store.get(controller, i);
  const agent = new FakeAgent({
    controllerUrl: controller,
    name: `${values['name-prefix']}-${i}`,
    index: i,
    platform,
    credentials: saved,
    enrollmentToken: tokens[Math.min(i - 1, tokens.length - 1)],
    display: { width: Number(screen[1]), height: Number(screen[2]) },
    camera: !values['no-camera'],
    touchIntervalS,
    log,
  });
  agent.on('enrolled', (creds: Credentials) => store.set(controller, i, creds));
  agent.on('disconnected', (code: number) => {
    // Revoked or unknown: forget the credentials so the next run enrolls again.
    if (code === CloseCode.AuthFailed) store.delete(controller, i);
  });
  agents.push(agent);
}

const results = await Promise.allSettled(agents.map((a) => a.start()));
results.forEach((r, i) => {
  if (r.status === 'rejected')
    log(`[${agents[i]!.name}] ${String((r.reason as Error).message ?? r.reason)}`);
});
const running = results.filter((r) => r.status === 'fulfilled').length;
if (running === 0) {
  log('no devices could start');
  process.exit(1);
}
log(`${running}/${count} simulated device(s) running against ${controller}. Ctrl+C to stop.`);

const shutdown = () => {
  for (const a of agents) void a.stop();
  setTimeout(() => process.exit(0), 200);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
