import type { App } from 'homey';
import type PanelDevice from '../../drivers/panel/device.ts';
import type { PanelSummary } from '../../drivers/panel/device.ts';

interface Request {
  homey: App['homey'];
  query: { ids?: string };
  params: { id?: string };
  body: { on?: unknown; brightness?: unknown } | null;
}

function devices(homey: App['homey']): PanelDevice[] {
  return homey.drivers.getDriver('panel').getDevices() as unknown as PanelDevice[];
}

function device({ homey, params }: Request): PanelDevice {
  const found = devices(homey).find((d) => d.getId() === params.id);
  if (!found) throw new Error(homey.__('error.removedFromHomey'));
  return found;
}

/** The Panels widget's API (widget.compose.json). It gets Homey's ids for the devices. */
export default {
  /** The chosen panels, in the order chosen; a device that is gone is left out. */
  status({ homey, query }: Request): Promise<{ panels: PanelSummary[] }> {
    const all = devices(homey);
    const panels = (query.ids ?? '')
      .split(',')
      .map((id) => all.find((d) => d.getId() === id))
      .filter((d) => d !== undefined)
      .map((d) => d.summary());
    return Promise.resolve({ panels });
  },

  /** A picture of a panel's screen, taken now. */
  async screen(request: Request): Promise<{ picture: string }> {
    return { picture: await device(request).widgetPicture('screen') };
  },

  /** A picture from a panel's (first) camera, taken now. */
  async camera(request: Request): Promise<{ picture: string }> {
    return { picture: await device(request).widgetPicture('camera') };
  },

  /** Turns the screen on or off, or sets the brightness for now. */
  async control(request: Request): Promise<void> {
    const panel = device(request);
    const { on, brightness } = request.body ?? {};
    if (typeof on === 'boolean') await panel.setScreen(on);
    if (typeof brightness === 'number') await panel.setBrightness(brightness);
  },
};
