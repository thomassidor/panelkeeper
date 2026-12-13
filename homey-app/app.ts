import Homey from 'homey';
import { parseConnection, type Connection } from './lib/controller.ts';
import { Panels } from './lib/panels.ts';

export default class PanelkeeperApp extends Homey.App {
  readonly panels = new Panels((message) => this.log(message));

  override onInit(): Promise<void> {
    this.homey.settings.on('set', (key: string) => {
      if (key === 'url' || key === 'token') this.connect();
    });
    this.connect();
    return Promise.resolve();
  }

  override onUninit(): void {
    this.panels.configure(null);
  }

  private connect(): void {
    let connection: Connection | null = null;
    try {
      const { settings } = this.homey;
      connection = parseConnection(settings.get('url'), settings.get('token'));
    } catch {
      // Not set up yet.
    }
    this.panels.configure(connection);
  }
}
