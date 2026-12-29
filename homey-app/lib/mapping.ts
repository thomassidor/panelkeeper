import type { PanelConfig, PanelInfo, PanelState } from './controller.ts';
import { Translatable } from './i18n.ts';

type Camera = PanelInfo['cameras'][number];
export type Schedule = PanelConfig['display']['schedule'];

/** The Homey capabilities a panel gets, from what it reports. */
export function capabilitiesFor(panel: PanelInfo): string[] {
  const can = (c: string) => panel.capabilities.includes(c);
  const battery = panel.state?.battery;
  return [
    ...(can('display.power') ? ['onoff'] : []),
    ...(can('display.brightness') ? ['dim'] : []),
    ...(can('kiosk') ? ['panel_url', 'alarm_generic'] : []),
    ...(battery?.level != null ? ['measure_battery', 'panel_charging'] : []),
    ...(battery?.temperatureC != null ? ['measure_temperature'] : []),
    ...(panel.state?.screen?.lightLux != null ? ['measure_luminance'] : []),
    // A motion sensor once it can see people: on the panel, or on the controller for it.
    ...(panel.cameras.length ? ['alarm_motion'] : []),
    ...(can('kiosk') ? ['button.reload', 'button.own_page', 'button.clear_cache'] : []),
    ...(can('kiosk.maintenance') ? ['button.maintenance'] : []),
    ...(can('device.reboot') ? ['button.reboot'] : []),
  ];
}

/** Whether the battery is low (below 15 % and not charging); not without a level. */
export function batteryLow(battery: PanelState['battery']): boolean {
  return (battery?.level ?? 100) < 15 && battery?.charging !== true;
}

/**
 * The brightness to send to a panel: a whole number from 0 to 100, the nearest to what was asked.
 * Throws for what isn't a number at all.
 */
export function brightnessPercent(asked: unknown): number {
  if (typeof asked !== 'number' || !Number.isFinite(asked))
    throw new Translatable('error.brightness');
  return Math.round(Math.min(100, Math.max(0, asked)));
}

/** Values for the capabilities; null where the panel doesn't know. */
export function capabilityValues(
  state: PanelState | null,
): Record<string, boolean | number | string | null> {
  const { screen, kiosk, battery } = state ?? {};
  return {
    onoff: screen?.on ?? null,
    dim: screen?.brightness == null ? null : screen.brightness / 100,
    panel_url: kiosk?.url ?? null,
    // Needs attention: the page failed (an update that failed is added by the device).
    alarm_generic: kiosk?.loaded == null ? null : kiosk.loaded === false && !!kiosk.lastError,
    measure_battery: battery?.level ?? null,
    panel_charging: battery?.charging ?? null,
    measure_temperature: battery?.temperatureC ?? null,
    measure_luminance: screen?.lightLux ?? null,
  };
}

export type Settings = Record<string, unknown>;

/**
 * Which side a camera is on, for the person detection setting: by its name ("Front camera",
 * "Rear camera"), or else the first is the front one and the second the rear one.
 */
function sideOf(cameras: Camera[], camera: Camera): 'front' | 'rear' {
  if (/^(rear|back)\b/i.test(camera.label)) return 'rear';
  if (/^front\b/i.test(camera.label)) return 'front';
  return cameras.indexOf(camera) === 1 ? 'rear' : 'front';
}

/** The camera the person detection setting means; null for "off". */
function cameraFor(cameras: Camera[], side: unknown): string | null {
  if (side !== 'front' && side !== 'rear') return null;
  const camera = cameras.find((c) => sideOf(cameras, c) === side);
  if (!camera)
    throw new Translatable(side === 'front' ? 'error.noFrontCamera' : 'error.noRearCamera');
  return camera.id;
}

/**
 * Homey's device settings for a config. The night is the schedule's first window; while it is off,
 * its times are those of the schedule that was `kept`, or else stay what they are in Homey.
 */
export function settingsFromConfig(
  config: PanelConfig,
  cameras: Camera[] = [],
  kept: Schedule = [],
): Settings {
  const { schedule } = config.display;
  const night = schedule[0] ?? kept[0];
  const watched = cameras.find((c) => c.id === config.detection?.cameraId);
  return {
    kiosk_url: config.kiosk.url,
    brightness: config.display.brightness,
    off_mode: config.display.offMode,
    video_encoder: config.video?.encoder ?? 'auto',
    detection_camera: watched ? sideOf(cameras, watched) : 'off',
    detection_where: config.detection?.where ?? 'auto',
    detection_wake: config.detection?.wakeScreen ?? false,
    night_enabled: schedule.length > 0,
    ...(night && {
      night_from: night.from,
      night_to: night.to,
      night_brightness: night.brightness,
    }),
  };
}

const nightChanged = (changed: string[]) => changed.some((k) => k.startsWith('night_'));

/**
 * The schedule with the changed night settings in its first window, and whether it is on. That is
 * the panel's own schedule, or while it has none, the one `kept` when the night was turned off.
 */
function changedNight(
  settings: Settings,
  changed: string[],
  current: Schedule,
  kept: Schedule,
): { on: boolean; schedule: Schedule } {
  const [night, ...others] = current.length ? current : kept;
  // Only what changed: the rest may be old in Homey.
  const use = (key: string) => !night || changed.includes(key);
  const window = {
    from: use('night_from') ? time(settings.night_from) : night!.from,
    to: use('night_to') ? time(settings.night_to) : night!.to,
    brightness: use('night_brightness') ? Number(settings.night_brightness) : night!.brightness,
  };
  const on = changed.includes('night_enabled')
    ? settings.night_enabled === true
    : current.length > 0;
  return { on, schedule: [window, ...others] };
}

/**
 * The schedule to keep for when the night is turned on again, if the changed settings turn it off
 * or change it while it is off; else null.
 */
export function scheduleToKeep(
  settings: Settings,
  changed: string[],
  current: PanelConfig,
  kept: Schedule = [],
): Schedule | null {
  if (!nightChanged(changed)) return null;
  const { on, schedule } = changedNight(settings, changed, current.display.schedule, kept);
  return on ? null : schedule;
}

/**
 * The config patch for changed device settings. `current` has what the patch must keep, and `kept`
 * the schedule from when the night was turned off.
 */
export function configPatch(
  settings: Settings,
  changed: string[],
  current: PanelConfig,
  cameras: Camera[] = [],
  kept: Schedule = [],
): object {
  const kiosk: Record<string, unknown> = {};
  const display: Record<string, unknown> = {};
  if (changed.includes('kiosk_url')) kiosk.url = settings.kiosk_url;
  if (changed.includes('brightness')) display.brightness = settings.brightness;
  if (changed.includes('off_mode')) display.offMode = settings.off_mode;

  if (nightChanged(changed)) {
    const { on, schedule } = changedNight(settings, changed, current.display.schedule, kept);
    if (on) display.schedule = schedule;
    else if (current.display.schedule.length) display.schedule = [];
  }
  // Only what changed: the camera may be one this can't tell apart, or away for now.
  const detection: Record<string, unknown> = {};
  if (changed.includes('detection_camera'))
    detection.cameraId = cameraFor(cameras, settings.detection_camera);
  if (changed.includes('detection_where')) detection.where = settings.detection_where;
  if (changed.includes('detection_wake')) detection.wakeScreen = settings.detection_wake === true;
  return {
    ...(Object.keys(kiosk).length ? { kiosk } : {}),
    ...(Object.keys(display).length ? { display } : {}),
    ...(changed.includes('video_encoder') ? { video: { encoder: settings.video_encoder } } : {}),
    ...(Object.keys(detection).length ? { detection } : {}),
  };
}

function time(value: unknown): string {
  if (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return value;
  throw new Translatable('error.time');
}
