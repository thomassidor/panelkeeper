import type { App } from 'homey';
import { ControllerClient, parseConnection } from './lib/controller.ts';

interface Request {
  homey: App['homey'];
  body: { url?: unknown; token?: unknown };
}

export default {
  /** The settings page's button: saves the connection if it works. */
  async test({ homey, body }: Request): Promise<{ panels: number }> {
    const { url, token } = parseConnection(body.url, body.token);
    const panels = await new ControllerClient({ url, token }).panels();
    homey.settings.set('url', url);
    homey.settings.set('token', token);
    return { panels: panels.length };
  },
};
