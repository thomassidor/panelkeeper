// Tries out everything the Android agent does, on an emulator that dev-provision.sh enrolled in
// a throwaway controller (pnpm demo). Never on a real tablet: it changes settings and reboots.
//
//   node agent-android/scripts/emulator-test.ts <controller url> <api token> <out folder>
//
// Set ADB to the path of adb if it isn't on the PATH.
//
// UPDATE=<.pkupdate file> also updates the app through the controller, to a newer build of it:
//   ./gradlew :app:assembleDebug -PtestOnly=false -PversionCode=2000000000 -PversionName=99.0.0-test
// The app on the emulator must be built with -PtestOnly=false too (testOnly apps can't update
// themselves, and can't be taken off without wiping the emulator), and the controller must trust
// the file's signature (PK_ARTIFACT_PUBLIC_KEY).
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

const [base, token, out] = process.argv.slice(2);
if (!base || !token || !out) throw new Error('usage: emulator-test.ts <controller> <token> <out>');
mkdirSync(out, { recursive: true });

const SERIAL = process.env.ANDROID_SERIAL ?? 'emulator-5554';
if (!SERIAL.startsWith('emulator-')) throw new Error(`${SERIAL} is not an emulator`);
const shell = (...args: string[]) =>
  execFileSync(process.env.ADB ?? 'adb', ['-s', SERIAL, 'shell', ...args], {
    encoding: 'utf8',
  }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const api = (path: string, method = 'GET', body?: unknown, signal?: AbortSignal) =>
  fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });

interface Device {
  id: string;
  platform: string;
  online: boolean;
  state: {
    screen: { on: boolean; brightness: number };
    kiosk: { url: string; title: string | null; loaded: boolean; lastError: string | null };
    system: { uptimeS: number };
    lastInteractionAt: string | null;
  };
  configVersion: number;
  appliedConfigVersion: number;
  agentVersion: string | null;
}
const { devices } = (await (await api('/api/v1/devices')).json()) as { devices: Device[] };
const id = devices.find((d) => d.platform === 'android' && d.online)?.id;
if (!id) throw new Error('no Android device is online');
const device = async () => (await (await api(`/api/v1/devices/${id}`)).json()) as Device;

const cmd = async (name: string, params: Record<string, unknown> = {}) => {
  const res = await api(`/api/v1/devices/${id}/commands`, 'POST', { name, params });
  return (await res.json()) as {
    ok?: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
};
const mustWork = async (name: string, params: Record<string, unknown> = {}) => {
  const res = await cmd(name, params);
  if (!res.ok) throw new Error(`${name}: ${JSON.stringify(res)}`);
  return res.data ?? {};
};
const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(300);
  }
};
const config = async (patch: unknown) => {
  const res = await api(`/api/v1/devices/${id}/config`, 'PATCH', patch);
  if (!res.ok) throw new Error(`config: ${await res.text()}`);
  await until('config applied', async () => {
    const d = await device();
    return d.configVersion === d.appliedConfigVersion;
  });
};
const picture = async (kind: string, file: string, query = '') => {
  const res = await api(`/api/v1/devices/${id}/${kind}.jpg${query}`);
  const data = Buffer.from(await res.arrayBuffer());
  if (!res.ok) throw new Error(`${kind}.jpg: ${data.toString()}`);
  if (data.readUInt16BE(0) !== 0xffd8) throw new Error(`${kind}.jpg is not a JPEG`);
  writeFileSync(join(out, file), data);
};
const stream = async (kind: string, query = '') => {
  const abort = new AbortController();
  const res = await api(
    `/api/v1/devices/${id}/${kind}.mjpeg${query}`,
    'GET',
    undefined,
    abort.signal,
  );
  if (!res.ok) throw new Error(`${kind}.mjpeg: ${await res.text()}`);
  let frames = 0;
  const reader = res.body!.getReader();
  const end = Date.now() + 10_000;
  while (frames < 5 && Date.now() < end) {
    const { value, done } = (await reader.read()) as { value?: Uint8Array; done: boolean };
    if (done || !value) break;
    frames += Buffer.from(value).toString('latin1').split('image/jpeg').length - 1;
  }
  abort.abort();
  if (frames < 5) throw new Error(`${kind}.mjpeg: only ${frames} frames`);
};
const brightness = () => Number(shell('settings get system screen_brightness'));
const locked = () => /mLockTaskModeState=LOCKED/.test(shell('dumpsys activity activities'));
/** The activity in front; Android 12 and older name the line differently. */
const onTop = () =>
  /(?:topResumedActivity=|mResumedActivity: ).*/.exec(shell('dumpsys activity activities'))?.[0] ??
  '';
const kioskOnTop = () => onTop().includes('KioskActivity');
const oneKiosk = () =>
  shell('dumpsys activity activities').match(/Hist .*KioskActivity/g)?.length === 1;
const awake = () => /mWakefulness=Awake/.test(shell('dumpsys power'));
const cameraOpen = () => !/Active Camera Clients:\s*\[\]/.test(shell('dumpsys media.camera'));
const tap = () => shell('input tap 1000 600');
const equal = (a: unknown, b: unknown, what: string) => {
  if (a !== b) throw new Error(`${what}: expected ${String(b)}, got ${String(a)}`);
};

let failures = 0;
/** ONLY=<regex> runs just the tests whose names match. */
const only = new RegExp(process.env.ONLY ?? '');
const test = async (name: string, run: () => Promise<void>) => {
  if (!only.test(name)) return;
  try {
    await run();
    console.log(`ok    ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
    try {
      console.log(
        shell(
          'dumpsys activity activities | grep -E "mLockTaskModeState|ResumedActivity|KeyguardShowing="; logcat -d -t 400 -v time | grep -E "panelkeeper *\\(|START u0|LockTask" | cut -c1-220 | tail -15',
        ),
      );
    } catch {
      // adb is gone
    }
  }
};

const welcome = (await device()).state.kiosk.url;

await test('the kiosk is locked', () => until('lock task', locked));
await test('home and recents stay in the kiosk', async () => {
  shell(
    'input keyevent KEYCODE_HOME; input keyevent KEYCODE_APP_SWITCH; input keyevent KEYCODE_BACK',
  );
  await sleep(1500);
  equal(kioskOnTop(), true, 'kiosk on top');
});
const focused = () => /mCurrentFocus=.*/.exec(shell('dumpsys window'))?.[0] ?? '';
await test('the status bar shows when asked to, and cannot be pulled down', async () => {
  const statusBarShown = () =>
    /type=statusBars.* visible=true|ITYPE_STATUS_BAR.* visible=true/.test(shell('dumpsys window')) ||
    /Window #\d+ Window\{\S+ u0 StatusBar\}(?:(?!Window #)[\s\S])*isVisible=true/.test(
      shell('dumpsys window windows'),
    );
  await config({ android: { statusBar: true } });
  await until('shown', statusBarShown);
  for (let i = 0; i < 2; i++) shell('input swipe 600 2 600 700 300');
  shell('cmd statusbar expand-settings');
  await sleep(1500);
  equal(/KioskActivity/.test(focused()), true, `the kiosk has the focus (${focused()})`);
  equal(locked(), true, 'locked');
  await picture('screen', 'status-bar.jpg', '?maxWidth=804');
  await config({ android: { statusBar: false } });
  await until('hidden', () => !statusBarShown());
});
await test('screenshot', () => picture('screen', 'screen.jpg'));
await test('screen stream', () => stream('screen'));
await test('front camera', () => picture('camera', 'front.jpg', '?cameraId=front'));
await test('back camera', () => picture('camera', 'back.jpg', '?cameraId=back'));
await test('camera stream, and the camera closes after it', async () => {
  await stream('camera', '?cameraId=front');
  await until('camera closed', () => !cameraOpen(), 25_000);
});
/** Whether a JPEG is wider than it is high, from its start-of-frame segment. */
const isWide = (file: string) => {
  const data = readFileSync(join(out, file));
  let at = 2;
  while (![0xc0, 0xc1, 0xc2].includes(data[at + 1]!)) at += 2 + data.readUInt16BE(at + 2);
  return data.readUInt16BE(at + 7) > data.readUInt16BE(at + 5);
};
await test('an open camera turns with the screen', async () => {
  // Not with android.rotation: a config turns the camera anyway.
  const turn = (rotation: number) => shell(`settings put system user_rotation ${rotation}`);
  shell('settings put system accelerometer_rotation 0');
  turn(0);
  const abort = new AbortController();
  const watching = await api(
    `/api/v1/devices/${id}/camera.mjpeg?cameraId=front`,
    'GET',
    undefined,
    abort.signal,
  );
  // Read all the time, so the camera stays open until the end.
  const reading = watching.body!.pipeTo(new WritableStream()).catch(() => undefined);
  const wide = async () => {
    await picture('camera', 'turned.jpg', '?cameraId=front');
    return isWide('turned.jpg');
  };
  try {
    const before = await wide();
    turn(1);
    await until('turned', async () => (await wide()) !== before);
    turn(0);
    await until('turned back', async () => (await wide()) === before);
  } finally {
    abort.abort();
    await reading;
    turn(0);
    shell('settings put system accelerometer_rotation 1');
  }
});
// Needs ffmpeg, and a controller with live video (which pnpm demo has).
const liveVideo = async (cameraId: string, file: string) => {
  const since = new Date().toISOString();
  const res = await api(`/api/v1/devices/${id}/video`, 'POST', { cameraId });
  if (!res.ok) throw new Error(`video: ${await res.text()}`);
  const url = new URL(((await res.json()) as { url: string }).url);
  url.hostname = new URL(base).hostname; // the emulator's name for this computer is another
  await promisify(execFile)(
    'ffmpeg',
    ['-v', 'error', '-y', '-rtsp_transport', 'tcp', '-i', url.href].concat([
      ...['-frames:v', '60', '-c', 'copy', join(out, `${file}.mp4`)],
      ...['-frames:v', '60', '-update', '1', join(out, `${file}.jpg`)],
    ]),
    { timeout: 60_000 },
  );
  const audit = await (await api(`/api/v1/audit?deviceId=${id}&limit=20`)).json();
  const started = (audit as { entries: { ts: string; action: string; params: unknown }[] }).entries
    .filter((e) => e.action === 'cmd:camera.stream.start' && e.ts >= since)
    .map((e) => (e.params as { codec?: string }).codec ?? 'jpeg');
  return started.join();
};
await test('live video, encoded on the tablet', async () => {
  await config({ video: { encoder: 'tablet' } });
  equal(await liveVideo('front', 'video-front'), 'h264', 'codec');
  await until('camera closed', () => !cameraOpen(), 25_000);
  equal(await liveVideo('back', 'video-back'), 'h264', 'codec');
  await until('camera closed', () => !cameraOpen(), 25_000);
});
await test('live video, encoded on the controller', async () => {
  await config({ video: { encoder: 'controller' } });
  equal(await liveVideo('front', 'video-nas'), 'jpeg', 'codec');
  await config({ video: { encoder: 'auto' } });
});
await test('live video and pictures at once', async () => {
  const video = liveVideo('front', 'video-shared');
  await Promise.all([video, stream('camera', '?cameraId=front')]);
  await picture('camera', 'during-video.jpg', '?cameraId=front&maxWidth=641');
  await until('camera closed', () => !cameraOpen(), 25_000);
});
await test('brightness', async () => {
  await mustWork('display.setBrightness', { value: 40 });
  equal(brightness(), 102, 'brightness');
});
await test('black screen: a tap wakes it', async () => {
  await mustWork('display.setBrightness', { value: 40 });
  await mustWork('display.setPower', { on: false });
  equal(brightness(), 0, 'brightness when off');
  equal(awake(), true, 'panel awake');
  await sleep(500);
  tap();
  await until('on again', async () => (await device()).state.screen.on);
  await until('brightness back', () => brightness() === 102);
  if (!(await device()).state.lastInteractionAt) throw new Error('the touch was not reported');
});
await test('panel off and on', async () => {
  await config({ display: { offMode: 'off' } });
  await mustWork('display.setPower', { on: false });
  await until('asleep', () => !awake());
  await mustWork('display.setPower', { on: true });
  await until('awake', () => awake());
  await until('kiosk on top', kioskOnTop);
  await sleep(1000);
  await picture('screen', 'after-wake.jpg', '?maxWidth=801');
  await config({ display: { offMode: 'black' } });
});
await test('power button off and on is reported', async () => {
  shell('input keyevent KEYCODE_POWER');
  await until('reported off', async () => !(await device()).state.screen.on);
  shell('input keyevent KEYCODE_POWER');
  await until('reported on', async () => (await device()).state.screen.on);
});
await test('a page that fails is reported, and a good one recovers', async () => {
  await mustWork('kiosk.loadUrl', { url: 'http://10.0.2.2:9/' });
  await until('error', async () => (await device()).state.kiosk.lastError !== null);
  await picture('screen', 'error.jpg', '?maxWidth=802');
  await mustWork('kiosk.loadUrl', { url: welcome });
  await until('loaded', async () => {
    const k = (await device()).state.kiosk;
    return k.loaded && k.lastError === null;
  });
});
/**
 * A page with a live video. A tap opens it full screen: in turn a box around it, which another tap
 * closes, and the video itself, which gets Chrome's own controls. The title says what is going on.
 */
const VIDEO_PAGE = `<!doctype html><title>page</title>
<meta name="viewport" content="width=device-width">
<body style="margin:0;background:#fff">
<div><video autoplay muted playsinline style="width:100vw;height:60vh"></video></div>
<script>
  const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
  const draw = canvas.getContext('2d');
  setInterval(() => {
    draw.fillStyle = '#0a0';
    draw.fillRect(0, 0, 640, 360);
    draw.fillStyle = '#fff';
    draw.fillRect((Date.now() / 10) % 640, 160, 40, 40);
  }, 100);
  const video = document.querySelector('video');
  video.srcObject = canvas.captureStream(10);
  const failed = (e) => (document.title = 'refused: ' + e.message);
  let turn = 0;
  document.onclick = () =>
    document.fullscreenElement
      ? document.exitFullscreen()
      : (turn++ % 2 ? video : video.parentElement).requestFullscreen().catch(failed);
  document.onfullscreenchange = () =>
    (document.title = document.fullscreenElement ? 'full screen' : 'page again');
</script>`;
await test('a video opens full screen, and leaves it to the same page', async () => {
  let loads = 0;
  const server = createServer((req, res) => {
    if (req.url === '/') loads++;
    res.setHeader('content-type', 'text/html').end(VIDEO_PAGE);
  });
  await new Promise<void>((done) => server.listen(0, '0.0.0.0', done));
  const title = async () => (await device()).state.kiosk.title;
  const open = async () => {
    tap();
    await until(`full screen (${await title()})`, async () => (await title()) === 'full screen');
    await sleep(1000);
  };
  const back = async (how: string) => {
    await until(`left by ${how}`, async () => (await title()) === 'page again');
    equal(loads, 1, `page loads after ${how}`);
    equal(locked(), true, 'locked');
    await sleep(1000);
  };
  try {
    const { port } = server.address() as AddressInfo;
    await mustWork('kiosk.loadUrl', { url: `http://10.0.2.2:${port}/` });
    await until('loaded', async () => (await title()) === 'page');
    await sleep(2000);
    await picture('screen', 'video-page.jpg', '?maxWidth=805');
    await open();
    await picture('screen', 'video-full.jpg', '?maxWidth=805');
    tap();
    await back('the page');
    await picture('screen', 'video-page-again.jpg', '?maxWidth=806');
    await open();
    tap();
    await sleep(500);
    await picture('screen', 'video-controls.jpg', '?maxWidth=805');
    shell('input keyevent KEYCODE_BACK');
    await back('Back');
    await open();
    await mustWork('input.key', { key: 'Escape' });
    await back('Escape');
    // Another page takes its place, and doesn't stay behind the video.
    await open();
    await mustWork('kiosk.loadUrl', { url: welcome });
    await until('loaded', async () => {
      const k = (await device()).state.kiosk;
      return k.loaded && k.url === welcome;
    });
    await sleep(2000);
    await picture('screen', 'after-video.jpg', '?maxWidth=805');
  } finally {
    server.close();
    server.closeAllConnections();
    await mustWork('kiosk.loadUrl', { url: welcome });
  }
});
await test('file: addresses are refused', async () => {
  const res = await cmd('kiosk.loadUrl', { url: 'file:///data/system/users.list' });
  equal(res.error?.code, 'invalid_params', 'error');
});
await test('reload and clear cache', async () => {
  await mustWork('kiosk.reload', { hard: true });
  await mustWork('kiosk.clearCache');
  await until('loaded', async () => (await device()).state.kiosk.loaded);
});
await test('a crashed page comes back', async () => {
  await mustWork('kiosk.loadUrl', { url: welcome });
  await until('loaded', async () => (await device()).state.kiosk.loaded);
  const pid = shell('pidof com.thomassidor.panelkeeper');
  const renderer = () =>
    /(\d+) \S*webview:sandboxed_process/.exec(shell('ps -A -o PID,NAME'))?.[1] ??
    /(\d+) \S*sandboxed_process/.exec(shell('ps -A -o PID,NAME'))?.[1];
  const first = renderer();
  if (!first) throw new Error('found no page process');
  shell('su', '0', 'kill', '-9', first);
  await until('a new page process', () => ![undefined, first].includes(renderer()));
  await until('loaded', async () => (await device()).state.kiosk.loaded);
  equal(shell('pidof com.thomassidor.panelkeeper'), pid, 'app process');
});
await test('maintenance opens settings, and the kiosk returns', async () => {
  await mustWork('kiosk.maintenance', { minutes: 1 });
  await until('unlocked', () => !locked());
  await until('settings on top', () => /settings/i.test(onTop()));
  const shot = await cmd('screen.capture');
  equal(shot.error?.message, 'kiosk_not_foreground', 'capture outside the kiosk');
  await until('locked again', () => locked(), 75_000);
  await until('kiosk on top', kioskOnTop);
});
await test('there is one kiosk', () => until('one kiosk', oneKiosk));
/** The tablet answers, which `online` doesn't prove right after the app died. */
const answers = async () => (await cmd('logs.tail', { lines: 1 })).ok === true;
/** Kills the app; the kiosk and the agent must both come back. */
const kill = async () => {
  shell('su', '0', 'kill', '-9', shell('pidof com.thomassidor.panelkeeper'));
  await sleep(2000);
  await until('locked', () => locked(), 30_000);
  await until('kiosk on top', kioskOnTop);
  await until('connected again', answers, 30_000);
};
await test('a killed app comes back to the kiosk, not to Settings', kill);
await test('an app killed later on comes back too', async () => {
  await sleep(10_000);
  await kill();
});
await test('an app killed during maintenance comes back too', async () => {
  await mustWork('kiosk.maintenance', { minutes: 1 });
  await until('unlocked', () => !locked());
  await sleep(3000);
  await kill();
});
await test('hidden apps', async () => {
  const hidden = () =>
    shell('dumpsys package com.google.android.dialer | grep -o hidden=true || true') !== '';
  await config({ android: { hiddenPackages: ['com.google.android.dialer'] } });
  await until('hidden', hidden);
  await config({ android: { hiddenPackages: [] } });
  await until('shown', () => !hidden());
});
await test('logs', async () => {
  const { lines } = await mustWork('logs.tail', { lines: 50 });
  if (!(lines as string[]).length) throw new Error('no log lines');
});
await test('restarting the agent', async () => {
  const pid = shell('pidof com.thomassidor.panelkeeper');
  await mustWork('agent.restart');
  await until(
    'new process',
    () => {
      const now = shell('pidof com.thomassidor.panelkeeper || true');
      return now !== '' && now !== pid;
    },
    150_000, // the fourth death in a row, for which Android 11 waits almost two minutes
  );
  await until('connected again', answers, 30_000);
  await until('locked', () => locked(), 30_000);
  await until('kiosk on top', kioskOnTop);
});
await test('a reboot ends in the kiosk, online', async () => {
  await mustWork('device.reboot');
  // Often too quick for the controller to notice that it was gone.
  const up = () => Number(shell('cut -d. -f1 /proc/uptime'));
  const before = up();
  await until(
    'rebooted',
    () => {
      try {
        return up() < before && shell('getprop sys.boot_completed') === '1';
      } catch {
        return false; // adb is gone for a while too
      }
    },
    180_000,
  );
  await until(
    'online',
    async () => {
      const d = await device();
      return d.online && d.state.system.uptimeS < 300;
    },
    120_000,
  );
  await until('locked', () => locked(), 30_000);
  await until('loaded', async () => (await device()).state.kiosk.loaded, 60_000);
  await sleep(10_000); // the emulator has no GPU, and is still busy
  await picture('screen', 'after-reboot.jpg', '?maxWidth=803');
});
await test('the camera still works after a reboot', () =>
  picture('camera', 'after-reboot-camera.jpg', '?cameraId=front&maxWidth=640'));

const update = process.env.UPDATE;
if (update) {
  await test('an update installs itself and ends in the kiosk, online', async () => {
    const res = await fetch(`${base}/api/v1/artifacts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(readFileSync(update)),
    });
    const artifact = (await res.json()) as { id: string; version: string };
    if (res.status !== 201) throw new Error(`upload: ${JSON.stringify(artifact)}`);
    const before = (await device()).agentVersion;
    equal(before === artifact.version, false, 'already on that version');
    const deployed = await api('/api/v1/deployments', 'POST', {
      artifactId: artifact.id,
      deviceIds: [id],
    });
    if (!deployed.ok) throw new Error(`deploy: ${await deployed.text()}`);
    await until(
      'the new version online',
      async () => {
        const d = await device();
        return d.online && d.agentVersion === artifact.version;
      },
      180_000,
    );
    await until('locked', () => locked(), 30_000);
    await until('one kiosk', oneKiosk);
    await until('loaded', async () => (await device()).state.kiosk.loaded, 60_000);
    const { deployments } = (await (await api('/api/v1/deployments')).json()) as {
      deployments: { artifactId: string; status: string; error: string | null }[];
    };
    const status = deployments.find((d) => d.artifactId === artifact.id);
    equal(status?.status, 'done', `deployment (${status?.error ?? ''})`);
    await sleep(5000);
    await picture('screen', 'after-update.jpg', '?maxWidth=803');
  });
}

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
