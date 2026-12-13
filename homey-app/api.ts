import type { App } from 'homey';
import { ControllerClient, parseConnection } from './lib/controller.ts';

interface Request {
  homey: App['homey'];
  body: { url?: unknown; token?: unknown };
}

export default {
  /** The settings page's button: saves the connection if it works. */
  async test({ homey, body }: Request): Promise<{ panels: number }> {
    const t = (key: string, tags?: object) => homey.__(key, tags);
    const { url, token } = parseConnection(body.url, body.token, t);
    const panels = await new ControllerClient({ url, token }, t).panels();
    homey.settings.set('url', url);
    homey.settings.set('token', token);
    return { panels: panels.length };
  },
};
