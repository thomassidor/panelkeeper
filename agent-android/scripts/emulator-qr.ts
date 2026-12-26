// Sets up a freshly wiped emulator the way a QR code does, through Android's own setup screens,
// with the app and a setup code of a throwaway controller (pnpm demo). Never on a real tablet.
//
//   APP=<app-debug.apk> node --conditions=panelkeeper-source agent-android/scripts/emulator-qr.ts \
//     <controller url> <api token> <out folder>
//
// APP is a debug build made with -PtestOnly=false, as Android doesn't install testOnly apps from a QR
// code. It is signed with the key the demo trusts (pnpm signing-key, or PK_SIGNING_KEY for both) and
// uploaded; leave it out if the controller has the app. Needs ANDROID_HOME, a JDK and an emulator image
// without Google Play (it uses `su`). Set ADB if adb isn't on the PATH.
//
// Prints every screen Android shows, with the seconds since the scan, and ends with 1 if the panel
// isn't online and set up in the end. WAIT=<seconds> changes how long it may take (900).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeUpdateFile } from '../../agent-linux/scripts/sign.ts';
import { signingKeyFile } from '../../agent-linux/scripts/update-key.ts';

const [base, token, out] = process.argv.slice(2);
const sdk = process.env.ANDROID_HOME;
if (!base || !token || !out) throw new Error('usage: emulator-qr.ts <controller> <token> <out>');
if (!sdk) throw new Error('set ANDROID_HOME');
mkdirSync(out, { recursive: true });

const SERIAL = process.env.ANDROID_SERIAL ?? 'emulator-5554';
if (!SERIAL.startsWith('emulator-')) throw new Error(`${SERIAL} is not an emulator`);
const adb = (...args: string[]) =>
  execFileSync(process.env.ADB ?? 'adb', ['-s', SERIAL, ...args], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
const shell = (...args: string[]) => adb('shell', ...args).toString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = async (path: string, body?: unknown) => {
  const file = Buffer.isBuffer(body);
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': file ? 'application/octet-stream' : 'application/json',
    },
    body: file ? new Uint8Array(body) : body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
};

/** ScanQr.java as something app_process can run. */
function buildScanner(): string {
  const last = (dir: string) => join(dir, readdirSync(dir).sort().at(-1)!);
  const androidJar = join(last(join(sdk!, 'platforms')), 'android.jar');
  const source = join(dirname(fileURLToPath(import.meta.url)), 'ScanQr.java');
  const java = ['-source', '17', '-target', '17', '-nowarn', '-cp', androidJar, '-d', out!];
  execFileSync('javac', [...java, source], { stdio: 'inherit' });
  const jar = join(out!, 'scan-qr.jar');
  const d8 = join(last(join(sdk!, 'build-tools')), 'd8');
  const classes = ['--lib', androidJar, '--output', jar, join(out!, 'ScanQr.class')];
  execFileSync(d8, ['--min-api', '28', ...classes], { stdio: 'inherit' });
  return jar;
}

if (process.env.APP) {
  const update = join(out, 'app.pkupdate');
  const app = { artifact: process.env.APP, platform: 'android', version: '0.0.1-test' } as const;
  writeUpdateFile({ ...app, keyFile: signingKeyFile(), out: update });
  await api('/api/v1/artifacts', readFileSync(update));
}
const { id, androidQr } = (await api('/api/v1/enrollment-tokens', {
  label: 'QR test',
  platform: 'android',
  // No Wi-Fi: Android's scanner prepares that part, and this skips the scanner. The emulator is online.
})) as { id: string; androidQr: { payload: Record<string, unknown> } };
writeFileSync(join(out, 'qr.json'), JSON.stringify(androidQr.payload));
adb('push', join(out, 'qr.json'), '/data/local/tmp/qr.json');
adb('push', buildScanner(), '/data/local/tmp/scan-qr.jar');

// As a tablet on its first welcome screen. Animations would keep uiautomator waiting.
for (const scale of [
  'window_animation_scale',
  'transition_animation_scale',
  'animator_duration_scale',
])
  shell('settings', 'put', 'global', scale, '0');
shell('settings', 'put', 'global', 'device_provisioned', '0');
shell('settings', 'put', 'secure', 'user_setup_complete', '0');
shell('svc', 'data', 'disable');

const scan = 'CLASSPATH=/data/local/tmp/scan-qr.jar app_process / ScanQr /data/local/tmp/qr.json';
console.log(shell(`su 0 sh -c '${scan}'`).trim());
const start = Date.now();
const seconds = () => Math.round((Date.now() - start) / 1000);
const say = (what: string) => console.log(`${String(seconds()).padStart(4)} s  ${what}`);

const pngs = { count: 0 };
const picture = () =>
  writeFileSync(
    join(out, `${String(++pngs.count).padStart(2, '0')}.png`),
    adb('exec-out', 'screencap', '-p'),
  );

interface Node {
  text: string;
  pkg: string;
  button: boolean;
  x: number;
  y: number;
}
const screen = (): Node[] => {
  try {
    shell('uiautomator', 'dump', '/data/local/tmp/ui.xml');
    const xml = shell('cat', '/data/local/tmp/ui.xml');
    return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
      const attr = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? '';
      const [x1, y1, x2, y2] = [...attr('bounds').matchAll(/\d+/g)].map(Number);
      return {
        text: attr('text') || attr('content-desc'),
        pkg: attr('package'),
        button: attr('clickable') === 'true',
        x: (x1! + x2!) / 2,
        y: (y1! + y2!) / 2,
      };
    });
  } catch {
    return []; // moving; next time
  }
};

const setupCode = async () => {
  const { tokens } = (await api('/api/v1/enrollment-tokens')) as {
    tokens: { id: string; useCount: number; appDownload: { status: string } | null }[];
  };
  return tokens.find((t) => t.id === id)!;
};
const online = async () => {
  const { devices } = (await api('/api/v1/devices')) as {
    devices: { name: string; online: boolean; state?: { kiosk?: { loaded?: boolean } } }[];
  };
  return devices.some((d) => d.name === 'QR test' && d.online);
};
// `dpm list-owners` is missing on Android 9 and 10.
const owner = () =>
  (shell('dumpsys', 'device_policy').split('Device Owner:')[1] ?? '')
    .slice(0, 250)
    .includes('com.thomassidor.panelkeeper');

const YES = /^(next|accept.*|agree.*|continue|ok|done|got it|i agree|set up)$/i;
let shown = '';
let download = '';
let finalized = false;
let isOnline = false;
const end = start + Number(process.env.WAIT ?? 900) * 1000;
while (Date.now() < end && !isOnline) {
  const now = (await setupCode()).appDownload?.status ?? 'not asked for';
  if (now !== download) say(`the app: ${(download = now)}`);
  isOnline = await online();
  const nodes = screen();
  const text = nodes
    .filter((n) => n.text)
    .map((n) => n.text)
    .join(' | ');
  if (text && text !== shown) {
    shown = text;
    say(`[${nodes[0]?.pkg}] ${text.slice(0, 400)}`);
    picture();
  }
  if (
    /went wrong|already set up|(?:can|couldn)(?:.|&#39;)t (?:set up|download|install|use)/i.test(
      text,
    )
  )
    break;
  const yes = nodes.find((n) => YES.test(n.text) && n.pkg.includes('managedprovisioning'));
  if (yes) shell('input', 'tap', String(yes.x), String(yes.y));
  // The setup wizard does the last part, and the emulator has none.
  if (!finalized && owner() && !nodes.some((n) => n.pkg.includes('managedprovisioning'))) {
    finalized = true;
    say('device owner; now the last part, as the setup wizard does');
    shell('su 0 am start -a android.app.action.PROVISION_FINALIZATION');
    await sleep(5000);
    shell('settings', 'put', 'global', 'device_provisioned', '1');
    shell('settings', 'put', 'secure', 'user_setup_complete', '1');
    shell('input', 'keyevent', 'KEYCODE_HOME');
  }
  await sleep(2000);
}
await sleep(5000);
picture();
const top =
  /(?:topResumedActivity=|mResumedActivity: ).*/.exec(shell('dumpsys activity activities'))?.[0] ??
  '';
const kiosk = top.includes('KioskActivity');
say(`the end: device owner ${owner()}, online ${isOnline}, kiosk in front ${kiosk}`);
if (!owner() || !isOnline || !kiosk) process.exit(1);
