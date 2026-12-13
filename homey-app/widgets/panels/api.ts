import type { App } from 'homey';
import type PanelDevice from '../../drivers/panel/device.ts';
import type { PanelSummary } from '../../drivers/panel/device.ts';

interface Request {
  homey: App['homey'];
  query: { ids?: string };
  params: { id?: string };
}

function devices(homey: App['homey']): PanelDevice[] {
  return homey.drivers.getDriver('panel').getDevices() as unknown as PanelDevice[];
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
  async screen({ homey, params }: Request): Promise<{ picture: string }> {
    const device = devices(homey).find((d) => d.getId() === params.id);
    if (!device) throw new Error('This panel was removed from Homey.');
    return { picture: await device.screenPicture() };
  },
};
