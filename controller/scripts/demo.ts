// pnpm demo — a throwaway controller on http://127.0.0.1:8470 with simulated tablets, for
// trying the admin UI and the API without hardware. Everything lives in memory.
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { formatPublicKey } from '@panelkeeper/protocol';
import { demoPicture, FakeAgent } from '@panelkeeper/simulator';
import { buildController } from '../src/app.ts';
import { hashPassword } from 'keeperkit/auth';
import { settingsFromEnv } from '../src/settings.ts';
import { CONTROLLER_VERSION } from '../src/version.ts';
import { signingKeyFile } from './local-config.ts';

/** Updates signed with your key (`pnpm signing-key`) can be tried here; else a throwaway key. */
function updateKey(): string {
  if (process.env.PK_ARTIFACT_PUBLIC_KEY) return process.env.PK_ARTIFACT_PUBLIC_KEY;
  const file = signingKeyFile();
  return formatPublicKey(
    existsSync(file)
      ? createPublicKey(createPrivateKey(readFileSync(file)))
      : generateKeyPairSync('ed25519').publicKey,
  );
}

const count = Number(process.env.PK_DEMO_DEVICES ?? 3);
const password = process.env.PK_DEMO_PASSWORD ?? 'panelkeeper';
const port = Number(process.env.PK_PORT ?? 8470);
const localUrl = `http://127.0.0.1:${port}`;
// How devices reach it: a VM sees the host as 10.0.2.2 (installer-linux/test-vm.sh).
const publicUrl = process.env.PK_PUBLIC_URL ?? localUrl;

const settings = settingsFromEnv({
  ...process.env,
  PK_PUBLIC_URL: publicUrl,
  PK_ALLOW_INSECURE_HTTP: 'true',
  // In a container, only what Docker publishes reaches it (the command publishes to localhost).
  PK_HOST: process.env.PK_HOST ?? (existsSync('/.dockerenv') ? '0.0.0.0' : '127.0.0.1'),
  PK_PORT: String(port),
  PK_RTSP_PORT: process.env.PK_RTSP_PORT ?? '8554',
  PK_DATA_DIR: ':memory:',
  PK_LOG_LEVEL: process.env.PK_LOG_LEVEL ?? 'warn',
  PK_ADMIN_PASSWORD_HASH: await hashPassword(password),
  PK_ARTIFACT_PUBLIC_KEY: updateKey(),
});
const controller = buildController(settings);
await controller.listen();

const { token: apiToken } = controller.devices.createApiToken('demo');
const names = ['Kitchen', 'Hallway', 'Office', 'Bedroom', 'Garage', 'Living room'];
const agents = Array.from({ length: count }, (_, i) => {
  const platform = i === 1 ? 'android' : 'linux';
  const name = names[i] ?? `Panel ${i + 1}`;
  const { token } = controller.devices.createEnrollmentToken({ label: name, platform });
  return new FakeAgent({
    controllerUrl: localUrl,
    enrollmentToken: token,
    name,
    index: i + 1,
    platform,
    agentVersion: `${CONTROLLER_VERSION}-sim`,
    camera: i !== 2,
    // Like the Dell Venue 11 Pro: two cameras.
    cameras:
      i === 0
        ? [
            { id: 'video0', label: 'Integrated Webcam: Integrated W', maxWidth: 1920 },
            { id: 'video2', label: 'Rear Integrated Webcam: Rear In', maxWidth: 1920 },
          ]
        : undefined,
    touchIntervalS: 20,
    // A light that is on for five minutes, and off for five; the third tablet has no sensor.
    light: i === 2 ? undefined : () => (Math.floor(Date.now() / 300_000) % 2 ? 2 : 24),
    // A dashboard on the screen instead of the test pattern, for the first four names.
    screenPicture: demoPicture(name),
  });
});
await Promise.all(agents.map((a) => a.start()));

console.log(`
Panelkeeper demo running at ${localUrl}
  admin password: ${password}
  API token:      ${apiToken}
  ${count} simulated devices connected. Ctrl+C to stop.
`);

const stop = () => {
  for (const a of agents) void a.stop();
  void controller.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
