import Homey from 'homey';
import type PanelkeeperApp from '../../app.ts';
import { capabilitiesFor } from '../../lib/mapping.ts';
import type PanelDevice from './device.ts';

type Args<T = object> = T & { device: PanelDevice };

export default class PanelDriver extends Homey.Driver {
  override onInit(): Promise<void> {
    const { flow } = this.homey;

    flow
      .getDeviceTriggerCard('battery_below')
      .registerRunListener(
        ({ percent }: { percent: number }, state: { previous: number; level: number }) =>
          state.previous >= percent && state.level < percent,
      );

    flow.getConditionCard('is_online').registerRunListener(({ device }: Args) => device.isOnline());
    flow
      .getConditionCard('is_charging')
      .registerRunListener(({ device }: Args) => device.isCharging());
    flow
      .getConditionCard('battery_is_below')
      .registerRunListener(({ device, percent }: Args<{ percent: number }>) =>
        device.batteryBelow(percent),
      );
    flow
      .getConditionCard('url_contains')
      .registerRunListener(({ device, text }: Args<{ text: string }>) => device.showsUrl(text));
    flow
      .getConditionCard('detection_on')
      .registerRunListener(({ device }: Args) => device.detecting());

    const action = <T>(id: string, run: (args: Args<T>) => Promise<unknown>) =>
      flow.getActionCard(id).registerRunListener(run);
    action<{ url: string; persist?: boolean }>('show_url', ({ device, url, persist }) =>
      device.showUrl(url.trim(), persist === true),
    );
    action<{ url: string; minutes: number }>('show_url_for', ({ device, url, minutes }) =>
      device.showFor(url.trim(), minutes),
    );
    action('reload_page', ({ device }) => device.command('kiosk.reload'));
    action('clear_cache', ({ device }) => device.clearCache());
    action<{ minutes: number }>('maintenance', ({ device, minutes }) =>
      device.command('kiosk.maintenance', { minutes }),
    );
    action<{ brightness: number; persist?: boolean }>(
      'set_brightness',
      ({ device, brightness, persist }) => device.setBrightness(brightness, persist === true),
    );
    action<{ seconds: number }>('wake_screen', ({ device, seconds }) => device.wake(seconds));
    action('take_screenshot', async ({ device }) => ({
      screenshot: await device.takePicture('screen'),
    }));
    action('take_snapshot', async ({ device }) => ({
      snapshot: await device.takePicture('camera'),
    }));
    action<{ camera: string }>('watch_for_people', ({ device, camera }) => device.watchFor(camera));
    action('reboot', ({ device }) => device.command('device.reboot'));
    return Promise.resolve();
  }

  override async onPairListDevices() {
    const { panels } = this.homey.app as unknown as PanelkeeperApp;
    return (await panels.requireClient().panels()).map((panel) => ({
      name: panel.name,
      data: { id: panel.id },
      capabilities: capabilitiesFor(panel),
    }));
  }
}
