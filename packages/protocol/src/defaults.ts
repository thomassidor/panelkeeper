import type { DeviceConfig } from './schemas/config.ts';
import type { DeviceState } from './schemas/state.ts';

/** Config defaults. The controller merges stored overrides on top of these. */
export const DEFAULT_CONFIG: DeviceConfig = {
  name: 'panel',
  kiosk: { url: 'about:blank', reloadOnErrorS: 30, zoom: 1, userAgentSuffix: 'Panelkeeper' },
  display: {
    brightness: 70,
    screenTimeoutS: 0,
    schedule: [],
    wakeOnTouch: true,
    offMode: 'black',
    sun: { follow: false, darkBrightness: 30 },
    light: { follow: false, darkLux: null, brightLux: null },
  },
  video: { encoder: 'auto' },
  detection: { cameraId: null, where: 'auto', wakeScreen: false },
  cameras: {},
  timezone: 'UTC',
  location: null,
  updates: { osWindow: { from: '03:00', to: '05:00' } },
  android: { hiddenPackages: [], statusBar: false, maintenancePin: null, rotation: 'auto' },
  linux: { execAllowed: false, execAsRoot: false, rotation: 'normal', chargeLimit: 80 },
  telemetryIntervalS: 300,
};

/** A full state with every value unknown. */
export function emptyState(): DeviceState {
  return {
    screen: { on: null, brightness: null, lightLux: null },
    kiosk: { url: null, title: null, loaded: null, lastError: null },
    battery: { level: null, charging: null, health: null, temperatureC: null },
    network: { ip: null, ssid: null, rssiDbm: null },
    system: { uptimeS: null, cpuTempC: null, memFreeMb: null, storageFreeMb: null },
    configVersion: null,
    lastInteractionAt: null,
  };
}
