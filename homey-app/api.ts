import type { App } from 'homey';
import { ControllerClient, parseConnection } from './lib/controller.ts';
import { translator } from './lib/i18n.ts';

interface Request {
  homey: App['homey'];
  body?: { url?: unknown; token?: unknown };
}

export default {
  /** What the settings page shows: the address, and whether there is a token, never the token. */
  connection({ homey }: Request): Promise<{ url: string; tokenSaved: boolean }> {
    const url: unknown = homey.settings.get('url');
    const token: unknown = homey.settings.get('token');
    return Promise.resolve({
      url: typeof url === 'string' ? url : '',
      tokenSaved: typeof token === 'string' && token !== '',
    });
  },

  /** The settings page's button: saves the connection if it works. An empty token keeps it. */
  async test({ homey, body }: Request): Promise<{ panels: number }> {
    const t = translator({ homey });
    const saved: { url: unknown; token: unknown } = {
      url: homey.settings.get('url'),
      token: homey.settings.get('token'),
    };
    const { url, token } = parseConnection(body?.url, body?.token, saved, t);
    const panels = await new ControllerClient({ url, token }, t).panels();
    homey.settings.set('url', url);
    homey.settings.set('token', token);
    return { panels: panels.length };
  },
};
