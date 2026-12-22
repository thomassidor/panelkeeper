// The Linux agent: `node agent.js`, run by panelkeeper-agent.service as user `panelkeeper`.
import { AgentCore, type Credentials } from '@panelkeeper/agent-core';
import { CloseCode, type DeviceConfig } from '@panelkeeper/protocol';
import { LinuxDriver } from './driver.ts';
import { LOCAL_UI_PORT, startLocalUi, type LocalStatus } from './localui.ts';
import { pathsFromEnv } from './paths.ts';
import { Persist } from './persist.ts';
import { primaryIp } from './telemetry.ts';
import { UpdateClient } from './update.ts';
import { AGENT_VERSION } from './version.ts';

const log = (line: string) => console.log(line); // journald adds timestamps
const paths = pathsFromEnv();
const persist = new Persist(paths);

const status: LocalStatus = {
  name: 'Panelkeeper',
  status: 'Starting…',
  detail: '',
  ip: null,
  controllerUrl: '',
};
// The status and error pages. PK_LOCAL_UI_PORT moves them (CI runs the agent beside other
// things); on a tablet they stay on 8471, the start page kiosk-session gives Chrome.
const localUiPort = Number(process.env.PK_LOCAL_UI_PORT ?? LOCAL_UI_PORT);
await startLocalUi(() => ({ ...status, ip: primaryIp()?.ip ?? null }), localUiPort);

// Credentials from an earlier enrollment, else the installer's bootstrap file.
let device = await persist.device();
const bootstrap = device ? null : await persist.bootstrap();
if (!device && !bootstrap) {
  status.status = 'Not set up';
  status.detail = 'No /etc/panelkeeper/bootstrap.json. Reinstall with the Panelkeeper installer.';
  log('no credentials and no bootstrap.json; waiting');
  await new Promise(() => undefined); // keep the status page up
}
const controllerUrl = (device?.controllerUrl ?? bootstrap!.controllerUrl).replace(/\/+$/, '');
const name = device?.name ?? bootstrap!.name;
Object.assign(status, { name, controllerUrl, status: 'Connecting to the controller…' });

const saved = await persist.config();
// The panel may have been renamed since it was set up; the config has its name now.
if (saved?.config.name) status.name = saved.config.name;
const updates: UpdateClient = new UpdateClient({
  paths,
  controllerUrl,
  credentials: () => agent.credentials,
});
const driver = new LinuxDriver({
  paths,
  agentVersion: AGENT_VERSION,
  updates,
  initialUrl: `http://127.0.0.1:${localUiPort}/`,
});
const agent: AgentCore = new AgentCore(driver, {
  controllerUrl,
  name,
  enrollmentToken: bootstrap?.enrollmentToken,
  credentials: device?.credentials,
  config: saved ?? undefined,
  log,
});

agent.on('enrolled', (creds: Credentials) => {
  device = { controllerUrl, name, credentials: creds };
  void persist
    .saveDevice(controllerUrl, name, creds)
    .then(() => persist.removeBootstrap())
    .catch((err: unknown) => log(`saving credentials failed: ${String(err)}`));
});
agent.on('config', (cfg: DeviceConfig, version: number) => {
  if (cfg.name) status.name = cfg.name;
  void persist
    .saveConfig(version, cfg)
    .catch((err: unknown) => log(`saving config failed: ${String(err)}`));
});
agent.on('connected', () => {
  status.status = 'Connected';
  status.detail = 'Waiting for the page to show…';
});
agent.on('accepted', () => {
  void driver.kiosk.showStatusPage(false).catch((err: unknown) => log(`kiosk: ${String(err)}`));
  void (async () => {
    await updates.accepted(AGENT_VERSION);
    await driver.reportFailedUpdate();
  })().catch((err: unknown) => log(`update status: ${String(err)}`));
});
agent.on('disconnected', (code: number) => {
  status.status =
    code === CloseCode.AuthFailed
      ? 'Panel not registered'
      : code === CloseCode.ProtocolUnsupported
        ? 'Update required'
        : 'Connecting to the controller…';
  status.detail =
    code === CloseCode.AuthFailed
      ? 'The controller does not know this panel (removed?). Retrying every 15 minutes.'
      : '';
  // Until the controller takes it back, the panel says why rather than showing a page it can no
  // longer change (protocol §1). Other codes only mean a moment's reconnect: the page stays.
  if (code === CloseCode.AuthFailed || code === CloseCode.ProtocolUnsupported) {
    void driver.kiosk.showStatusPage(true).catch((err: unknown) => log(`kiosk: ${String(err)}`));
  }
});

const shutdown = () => void agent.stop().finally(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Enrollment can fail while the network comes up; keep trying.
for (let attempt = 0; ; attempt++) {
  try {
    await agent.start();
    break;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    status.status = 'Enrollment failed';
    status.detail = msg;
    log(msg);
    await agent.stop();
    await new Promise((r) => setTimeout(r, Math.min(60_000, 5_000 * 2 ** attempt)));
  }
}
