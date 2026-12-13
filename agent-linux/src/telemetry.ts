import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DeviceState } from '@panelkeeper/protocol';
import { list, readAttr, readNumber, writeAttr } from './sysfs.ts';

const run = promisify(execFile);

/**
 * The tablet's own battery. Supplies with `scope=Device` belong to peripherals (a Bluetooth
 * keyboard, mouse or pen), not to the tablet.
 */
export async function findBattery(sys: string): Promise<string | null> {
  const base = join(sys, 'class/power_supply');
  for (const name of await list(base)) {
    if ((await readAttr(base, name, 'type')) !== 'Battery') continue;
    if ((await readAttr(base, name, 'scope')) === 'Device') continue;
    return join(base, name);
  }
  return null;
}

export async function readBattery(dir: string | null): Promise<DeviceState['battery']> {
  if (!dir) return { level: null, charging: null, health: null, temperatureC: null };
  const status = await readAttr(dir, 'status');
  const temp = await readNumber(dir, 'temp'); // tenths of a degree
  const health = await readAttr(dir, 'health');
  let level = await readNumber(dir, 'capacity');
  if (level === null) {
    const now = (await readNumber(dir, 'energy_now')) ?? (await readNumber(dir, 'charge_now'));
    const full = (await readNumber(dir, 'energy_full')) ?? (await readNumber(dir, 'charge_full'));
    if (now !== null && full) level = Math.round((now / full) * 100);
  }
  return {
    level: level === null ? null : Math.max(0, Math.min(100, Math.round(level))),
    // "Not charging" = plugged in but held at the charge limit; that's not charging.
    charging: status === null ? null : status === 'Charging' || status === 'Full',
    health: health ? health.toLowerCase() : null,
    temperatureC: temp === null ? null : temp / 10,
  };
}

/**
 * Battery health from design vs. current full capacity, when the driver doesn't report `health`.
 * Returns e.g. "82%" (of design capacity).
 */
export async function batteryWear(dir: string | null): Promise<string | null> {
  if (!dir) return null;
  const full = (await readNumber(dir, 'energy_full')) ?? (await readNumber(dir, 'charge_full'));
  const design =
    (await readNumber(dir, 'energy_full_design')) ?? (await readNumber(dir, 'charge_full_design'));
  if (!full || !design) return null;
  return `${Math.round((full / design) * 100)}%`;
}

/**
 * Applies `linux.chargeLimit` where the kernel supports it. The Dell Venue 11 Pro's limit is set
 * in the BIOS instead (Dell "Custom" charge mode), which this can't see; then it does nothing.
 */
export async function applyChargeLimit(dir: string | null, limit: number): Promise<boolean> {
  if (!dir || (await readAttr(dir, 'charge_control_end_threshold')) === null) return false;
  await writeAttr(limit, dir, 'charge_control_end_threshold');
  return true;
}

/** The CPU package temperature, or the hottest thermal zone. */
export async function readCpuTemp(sys: string): Promise<number | null> {
  const base = join(sys, 'class/thermal');
  let hottest: number | null = null;
  for (const zone of await list(base)) {
    if (!zone.startsWith('thermal_zone')) continue;
    const milli = await readNumber(base, zone, 'temp');
    if (milli === null) continue;
    const c = Math.round(milli / 100) / 10;
    if ((await readAttr(base, zone, 'type')) === 'x86_pkg_temp') return c;
    if (hottest === null || c > hottest) hottest = c;
  }
  return hottest;
}

export async function readMemFreeMb(proc: string): Promise<number | null> {
  const info = await readAttr(proc, 'meminfo');
  const m = info ? /^MemAvailable:\s+(\d+) kB/m.exec(info) : null;
  return m ? Math.round(Number(m[1]) / 1024) : null;
}

export async function readUptimeS(proc: string): Promise<number | null> {
  const v = await readAttr(proc, 'uptime');
  const n = v ? Number(v.split(/\s+/)[0]) : NaN;
  return Number.isFinite(n) ? Math.round(n) : null;
}

export async function readStorageFreeMb(path: string): Promise<number | null> {
  try {
    const s = await statfs(path);
    return Math.round((s.bavail * s.bsize) / 1024 / 1024);
  } catch {
    return null;
  }
}

/** The first non-internal IPv4 address, preferring Wi-Fi. */
export function primaryIp(): { iface: string; ip: string } | null {
  const all = Object.entries(networkInterfaces()).flatMap(([iface, addrs]) =>
    (addrs ?? [])
      .filter((a) => a.family === 'IPv4' && !a.internal)
      .map((a) => ({ iface, ip: a.address })),
  );
  return all.find((a) => a.iface.startsWith('wl')) ?? all[0] ?? null;
}

/** Parses `iw dev <iface> link`. */
export function parseIwLink(out: string): { ssid: string | null; rssiDbm: number | null } {
  const ssid = /^\s*SSID: (.+)$/m.exec(out)?.[1] ?? null;
  const signal = /^\s*signal: (-?\d+) dBm/m.exec(out)?.[1];
  return { ssid, rssiDbm: signal === undefined ? null : Number(signal) };
}

export async function readNetwork(): Promise<DeviceState['network']> {
  const primary = primaryIp();
  if (!primary) return { ip: null, ssid: null, rssiDbm: null };
  if (!primary.iface.startsWith('wl')) return { ip: primary.ip, ssid: null, rssiDbm: null };
  try {
    const { stdout } = await run('iw', ['dev', primary.iface, 'link'], { timeout: 3000 });
    return { ip: primary.ip, ...parseIwLink(stdout) };
  } catch {
    return { ip: primary.ip, ssid: null, rssiDbm: null };
  }
}
