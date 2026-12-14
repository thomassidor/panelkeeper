import Homey from 'homey';
import { parseConnection, type Connection } from './lib/controller.ts';
import { translator } from './lib/i18n.ts';
import { Panels } from './lib/panels.ts';

export default class PanelkeeperApp extends Homey.App {
  readonly panels = new Panels((message) => this.log(message), translator(this));
  private tellWidgets: NodeJS.Timeout | null = null;

  override onInit(): Promise<void> {
    // The Panels widget reads the panels again when told; changes come in bursts.
    this.panels.on('change', () => {
      this.tellWidgets ??= setTimeout(() => {
        this.tellWidgets = null;
        this.homey.api.realtime('panels', null).catch((err: unknown) => this.error(err));
      }, 500);
    });
    this.homey.settings.on('set', (key: string) => {
      if (key === 'url' || key === 'token') this.connect();
    });
    this.connect();
    return Promise.resolve();
  }

  override onUninit(): void {
    this.panels.configure(null);
    if (this.tellWidgets) clearTimeout(this.tellWidgets);
  }

  private connect(): void {
    let connection: Connection | null = null;
    try {
      const { settings } = this.homey;
      connection = parseConnection(settings.get('url'), settings.get('token'), null, (key) => key);
    } catch {
      // Not set up yet.
    }
    this.panels.configure(connection);
  }
}
