import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@panelkeeper/protocol';
import { renderTestPattern } from '@panelkeeper/simulator';
import { JpegSplitter, ffmpegQuality, findCameras } from '../src/camera.ts';
import { Display, findBacklight, percentToRaw } from '../src/display.ts';
import { execArgv, runCommand } from '../src/exec.ts';
import type { Paths } from '../src/paths.ts';
import { Persist } from '../src/persist.ts';
import { writeKioskEnv } from '../src/system.ts';
import {
  applyChargeLimit,
  batteryWear,
  findBattery,
  parseIwLink,
  readBattery,
  readCpuTemp,
  readMemFreeMb,
  readUptimeS,
} from '../src/telemetry.ts';
import { LightSensor } from '../src/light.ts';
import {
  INPUT_EVENT_SIZE,
  TouchReader,
  containsTouchDown,
  parseInputDevices,
} from '../src/touch.ts';

let root: string;
const put = (path: string, value: string | number) => {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${value}\n`);
};
const get = (path: string) => readFileSync(join(root, path), 'utf8').trim();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pk-sys-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('light sensor', () => {
  it('reads lux from raw, offset and scale, past sensors of other kinds', async () => {
    put('bus/iio/devices/iio:device0/in_accel_x_raw', 12);
    put('bus/iio/devices/iio:device1/name', 'als');
    put('bus/iio/devices/iio:device1/in_illuminance_raw', 1234);
    put('bus/iio/devices/iio:device1/in_illuminance_offset', 6);
    put('bus/iio/devices/iio:device1/in_illuminance_scale', 0.1);
    const sensor = new LightSensor(root);
    expect(await sensor.read()).toBeCloseTo(124);
    expect(sensor.name).toBe('als');
    put('bus/iio/devices/iio:device1/in_illuminance_raw', 0);
    expect(await sensor.read()).toBeCloseTo(0.6);
  });

  it('prefers a value that is already in lux, and falls back to intensity', async () => {
    put('bus/iio/devices/iio:device0/in_intensity_both_raw', 50);
    expect(await new LightSensor(root).read()).toBe(50);
    put('bus/iio/devices/iio:device0/in_illuminance_input', 80);
    expect(await new LightSensor(root).read()).toBe(80);
  });

  it('finds a sensor whose driver loads later, and one that moved', async () => {
    const sensor = new LightSensor(root);
    expect(await sensor.read()).toBeNull();
    expect(sensor.name).toBeNull();
    put('bus/iio/devices/iio:device0/in_illuminance_raw', 40);
    expect(await sensor.read()).toBe(40);
    rmSync(join(root, 'bus/iio/devices/iio:device0'), { recursive: true });
    put('bus/iio/devices/iio:device3/in_illuminance_raw', 41);
    expect(await sensor.read()).toBe(41);
  });
});

describe('backlight', () => {
  it('prefers the raw interface and maps percent to raw values', async () => {
    put('class/backlight/acpi_video0/max_brightness', 100);
    put('class/backlight/acpi_video0/type', 'firmware');
    put('class/backlight/intel_backlight/max_brightness', 1500);
    put('class/backlight/intel_backlight/type', 'raw');
    put('class/backlight/intel_backlight/brightness', 1500);
    put('class/backlight/intel_backlight/bl_power', 0);
    const bl = await findBacklight(root);
    expect(bl?.name).toBe('intel_backlight');
    expect(percentToRaw(0, 1500)).toBe(0);
    expect(percentToRaw(1, 50)).toBe(1); // never "on" but dark
    expect(percentToRaw(40, 1500)).toBe(600);

    const d = new Display(bl);
    await d.setBrightness(40);
    expect(get('class/backlight/intel_backlight/brightness')).toBe('600');
    await d.setPower(false, 'off');
    expect(get('class/backlight/intel_backlight/brightness')).toBe('0');
    expect(get('class/backlight/intel_backlight/bl_power')).toBe('4');
    await d.setBrightness(60); // remembered while off, not applied
    expect(get('class/backlight/intel_backlight/brightness')).toBe('0');
    await d.setPower(true, 'off');
    expect(get('class/backlight/intel_backlight/bl_power')).toBe('0');
    expect(get('class/backlight/intel_backlight/brightness')).toBe('900');
  });

  it('finds nothing in a VM', async () => {
    expect(await findBacklight(root)).toBeNull();
    await new Display(null).setPower(false, 'black'); // no-op, no throw
  });
});

describe('telemetry', () => {
  it('reads the battery, its wear, and applies a charge limit when supported', async () => {
    put('class/power_supply/AC/type', 'Mains');
    put('class/power_supply/BAT0/type', 'Battery');
    put('class/power_supply/BAT0/status', 'Not charging');
    put('class/power_supply/BAT0/energy_now', 20_000_000);
    put('class/power_supply/BAT0/energy_full', 25_000_000);
    put('class/power_supply/BAT0/energy_full_design', 36_000_000);
    const dir = await findBattery(root);
    expect(dir).toMatch(/BAT0$/);
    expect(await readBattery(dir)).toEqual({
      level: 80,
      charging: false,
      health: null,
      temperatureC: null,
    });
    expect(await batteryWear(dir)).toBe('69%');
    expect(await applyChargeLimit(dir, 80)).toBe(false); // Venue: the BIOS does it
    put('class/power_supply/BAT0/charge_control_end_threshold', 100);
    expect(await applyChargeLimit(dir, 80)).toBe(true);
    expect(get('class/power_supply/BAT0/charge_control_end_threshold')).toBe('80');
  });

  it("ignores a peripheral's battery, such as a Bluetooth keyboard's", async () => {
    put('class/power_supply/hid-keyboard-battery/type', 'Battery');
    put('class/power_supply/hid-keyboard-battery/scope', 'Device');
    put('class/power_supply/hid-keyboard-battery/capacity', 40);
    expect(await findBattery(root)).toBeNull();
    put('class/power_supply/BAT1/type', 'Battery');
    put('class/power_supply/BAT1/scope', 'System');
    expect(await findBattery(root)).toMatch(/BAT1$/);
  });

  it('reads CPU temperature, memory and uptime', async () => {
    put('class/thermal/thermal_zone0/type', 'acpitz');
    put('class/thermal/thermal_zone0/temp', 61000);
    put('class/thermal/thermal_zone1/type', 'x86_pkg_temp');
    put('class/thermal/thermal_zone1/temp', 47500);
    expect(await readCpuTemp(root)).toBe(47.5);
    put('meminfo', 'MemTotal:        8000000 kB\nMemFree:  100 kB\nMemAvailable:    2048000 kB');
    expect(await readMemFreeMb(root)).toBe(2000);
    put('uptime', '3600.42 12000.00');
    expect(await readUptimeS(root)).toBe(3600);
  });

  it('parses iw link output', () => {
    expect(
      parseIwLink(
        'Connected to aa:bb (on wlp1s0)\n\tSSID: Example-IoT\n\tfreq: 5180\n\tsignal: -58 dBm\n',
      ),
    ).toEqual({ ssid: 'Example-IoT', rssiDbm: -58 });
    expect(parseIwLink('Not connected.')).toEqual({ ssid: null, rssiDbm: null });
  });
});

describe('camera', () => {
  it('lists capture nodes only', async () => {
    put('class/video4linux/video0/name', 'Integrated Webcam: Integrated W');
    put('class/video4linux/video0/index', 0);
    put('class/video4linux/video1/name', 'Integrated Webcam: Integrated W');
    put('class/video4linux/video1/index', 1); // metadata node
    expect(await findCameras(root, '/dev')).toEqual([
      { id: 'video0', label: 'Integrated Webcam', device: join('/dev', 'video0') },
    ]);
    expect(ffmpegQuality(100)).toBe(2);
    expect(ffmpegQuality(1)).toBe(31);
  });

  const labels = async () => (await findCameras(root, '/dev')).map((c) => c.label);

  // The Venue 11 Pro's: V4L2 cuts names at 31 characters.
  it('calls a rear camera that, and then the other one the front camera', async () => {
    put('class/video4linux/video0/name', 'Integrated Webcam: Integrated W');
    put('class/video4linux/video2/name', 'Integrated_Webcam_8M: Rear Inte');
    expect(await labels()).toEqual(['Front camera', 'Rear camera']);
  });

  it("uses the firmware's word for where a camera sits", async () => {
    put('class/video4linux/video0/name', 'USB Camera: USB Camera');
    put('class/video4linux/video0/device/x', ''); // the USB interface; its parent is the device
    put('class/video4linux/video0/physical_location/panel', 'back');
    put('class/video4linux/video2/name', 'USB Camera: USB Camera');
    put('class/video4linux/video2/device/x', '');
    put('class/video4linux/video2/physical_location/panel', 'front');
    expect(await labels()).toEqual(['Rear camera', 'Front camera']);
  });

  it('otherwise uses a tidied name, numbered if two are the same', async () => {
    put('class/video4linux/video0/name', 'HD_Webcam: HD_Webcam');
    put('class/video4linux/video2/name', 'HD_Webcam: HD_Webcam');
    put('class/video4linux/video4/name', 'Logitech BRIO');
    expect(await labels()).toEqual(['HD Webcam', 'HD Webcam 2', 'Logitech BRIO']);
  });

  it('splits concatenated JPEGs across arbitrary chunk boundaries', () => {
    const a = renderTestPattern({
      kind: 'camera',
      width: 64,
      height: 40,
      quality: 50,
      label: 'a',
      seed: 1,
    });
    const b = renderTestPattern({
      kind: 'camera',
      width: 64,
      height: 40,
      quality: 50,
      label: 'b',
      seed: 2,
    });
    const all = Buffer.concat([Buffer.from([1, 2, 3]), a, b]);
    const s = new JpegSplitter();
    const out: Buffer[] = [];
    for (let i = 0; i < all.length; i += 7) out.push(...s.push(all.subarray(i, i + 7)));
    // Every possible split point, including one between the two bytes of a marker.
    for (let cut = 1; cut < all.length; cut++) {
      const t = new JpegSplitter();
      const parts = [...t.push(all.subarray(0, cut)), ...t.push(all.subarray(cut))];
      expect(parts.length, `split at ${cut}`).toBe(2);
    }
    expect(out.map((j) => j.length)).toEqual([a.length, b.length]);
    expect(out[1]!.equals(b)).toBe(true);
  });
});

describe('touch', () => {
  const ev = (type: number, code: number, value: number) => {
    const b = Buffer.alloc(INPUT_EVENT_SIZE);
    b.writeUInt16LE(type, 16);
    b.writeUInt16LE(code, 18);
    b.writeInt32LE(value, 20);
    return b;
  };

  it('detects a finger going down, not lifting or moving', () => {
    expect(containsTouchDown(Buffer.concat([ev(3, 0x35, 100), ev(3, 0x39, 7), ev(0, 0, 0)]))).toBe(
      true,
    );
    expect(containsTouchDown(Buffer.concat([ev(1, 0x14a, 1)]))).toBe(true);
    expect(
      containsTouchDown(Buffer.concat([ev(3, 0x39, -1), ev(1, 0x14a, 0), ev(3, 0x35, 5)])),
    ).toBe(false);
  });

  // A FIFO stands in for the evdev node: reading it blocks until somebody writes to it.
  it.skipIf(process.platform === 'win32')(
    'reports touches, and never blocks the agent while nobody touches the screen',
    async () => {
      const fifo = join(root, 'event5');
      execFileSync('mkfifo', [fifo]);
      const screen = await open(fifo, 'r+');
      let touches = 0;
      const start = async () => {
        const r = new TouchReader(
          fifo,
          () => touches++,
          () => undefined,
        );
        await r.start();
        return r;
      };
      try {
        // More restarts than Node has file threads (4): each used to leave one stuck, after which
        // DNS lookups and file reads hung, and the process couldn't exit.
        for (let i = 0; i < 6; i++) (await start()).stop();
        // One that stops by itself says so, once, and not when it is told to stop.
        const ends: string[] = [];
        const lost = new TouchReader(
          fifo,
          () => undefined,
          (why) => ends.push(why),
        );
        await lost.start();
        (lost as unknown as { cat: { kill(): void } }).cat.kill();
        await expect.poll(() => ends).toEqual(['cat exited (SIGTERM)']);

        const reader = await start();
        const read = readFile(join(import.meta.dirname, 'hardware.test.ts'));
        const late = new Promise((r) => setTimeout(r, 2000, 'blocked'));
        expect(await Promise.race([read.then(() => 'read'), late])).toBe('read');

        const down = Buffer.alloc(INPUT_EVENT_SIZE);
        down.writeUInt16LE(1, 16); // EV_KEY
        down.writeUInt16LE(0x14a, 18); // BTN_TOUCH
        down.writeInt32LE(1, 20);
        await screen.write(down.subarray(0, 10)); // an event split over two reads still counts
        await new Promise((r) => setTimeout(r, 50));
        await screen.write(down.subarray(10));
        await expect.poll(() => touches).toBe(1);
        reader.stop();
      } finally {
        await screen.close();
      }
    },
  );

  it('finds touchscreens but not touchpads or keyboards', () => {
    const devices = `I: Bus=0018 Vendor=04f3 Product=2104
N: Name="ATML1000:00 03EB:8A10"
H: Handlers=mouse0 event5
B: EV=b
B: ABS=660800000000003

I: Bus=0011 Vendor=0002 Product=0007
N: Name="SynPS/2 Synaptics TouchPad"
H: Handlers=mouse1 event6
B: EV=b
B: REL=3
B: ABS=660800011000003

I: Bus=0011 Vendor=0001 Product=0001
N: Name="AT Translated Set 2 keyboard"
H: Handlers=sysrq kbd event0
B: EV=120013
`;
    expect(parseInputDevices(devices)).toEqual([
      { name: 'ATML1000:00 03EB:8A10', event: 'event5' },
    ]);
  });
});

describe('system', () => {
  it('runs commands without a shell and reports exit codes and timeouts', async () => {
    const node = process.execPath;
    expect(
      await runCommand([node, '-e', 'process.stdout.write("hi; $HOME")'], 5000, false),
    ).toEqual({
      exitCode: 0,
      stdout: 'hi; $HOME',
      stderr: '',
    });
    expect((await runCommand([node, '-e', 'process.exit(3)'], 5000, false)).exitCode).toBe(3);
    const slow = await runCommand([node, '-e', 'setTimeout(() => {}, 5000)'], 200, false);
    expect(slow.exitCode).toBeNull();
    expect(slow.stderr).toMatch(/killed after 200 ms/);
    await expect(runCommand(['no-such-binary-pk'], 1000, false)).rejects.toMatchObject({
      code: 'invalid_params',
    });
  });

  it('kills a command that ignores being asked to stop', async () => {
    const stubborn = 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 20000)';
    const started = Date.now();
    const res = await runCommand([process.execPath, '-e', stubborn], 500, false);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(res.exitCode).toBeNull();
    expect(res.stderr).toContain('[killed after 500 ms]');
  }, 25_000);

  it('stops a command that writes too much, and says so rather than blaming the timeout', async () => {
    const loud = await runCommand(
      [
        process.execPath,
        '-e',
        'process.stdout.write("x".repeat(400_000)); setTimeout(() => {}, 5000)',
      ],
      10_000,
      false,
    );
    expect(loud.exitCode).toBeNull();
    expect(loud.stdout.length).toBe(64 * 1024);
    expect(loud.stderr).toMatch(/stopped: more than 256 KB of output/);
    expect(loud.stderr).not.toMatch(/killed after/);
  });

  it('runs root commands through systemd-run, outside the agent sandbox, with the timeout', () => {
    expect(execArgv(['apt', 'install', '-y', 'sway'], 5000, false)).toEqual([
      'apt',
      'install',
      '-y',
      'sway',
    ]);
    expect(execArgv(['apt', 'install', '-y', 'a b; c'], 90_500, true)).toEqual([
      'sudo',
      '-n',
      '--',
      '/usr/bin/systemd-run',
      '--wait',
      '--pipe',
      '--quiet',
      '--collect',
      '--property=RuntimeMaxSec=91',
      '--',
      'apt',
      'install',
      '-y',
      'a b; c',
    ]);
    expect(execArgv(['true'], 10, true)).toContain('--property=RuntimeMaxSec=1');
  });

  it('rewrites kiosk.env only when rotation or zoom change', async () => {
    expect(await writeKioskEnv(root, { rotation: '90', zoom: 1.25 })).toBe(true);
    expect(get('kiosk.env')).toBe('PK_ROTATION=90\nPK_ZOOM=1.25');
    expect(await writeKioskEnv(root, { rotation: '90', zoom: 1.25 })).toBe(false);
  });

  it('ends up with the last config when several are saved at once', async () => {
    const paths = { etc: join(root, 'etc'), state: join(root, 'state') } as Paths;
    const persist = new Persist(paths);
    const configs = Array.from({ length: 20 }, (_, i) => ({
      ...DEFAULT_CONFIG,
      name: 'x'.repeat(5000 - i * 200),
    }));
    await Promise.all(configs.map((c, i) => persist.saveConfig(i, c)));
    expect(await persist.config()).toEqual({ version: 19, config: configs[19] });
  });

  it('keeps credentials private and survives a round trip', async () => {
    const p = new Persist({
      sys: root,
      proc: root,
      dev: root,
      etc: join(root, 'etc'),
      state: join(root, 'state'),
      opt: join(root, 'opt'),
      updater: join(root, 'updater'),
    });
    const creds = {
      deviceId: 'dev_1',
      deviceSecret: 's',
      wsUrl: 'wss://x/agent/ws',
      artifactPublicKey: 'k',
    };
    await p.saveDevice('https://pk', 'Hall', creds);
    expect(await p.device()).toEqual({
      controllerUrl: 'https://pk',
      name: 'Hall',
      credentials: creds,
    });
    if (process.platform !== 'win32') {
      expect(statSync(join(root, 'etc/device.json')).mode & 0o777).toBe(0o600);
    }
    expect(await p.bootstrap()).toBeNull();
  });
});
