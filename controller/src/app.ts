import Fastify, { type FastifyInstance } from 'fastify';
import { Artifacts } from './artifacts.ts';
import { Deployments } from './deployments.ts';
import { DeviceService } from './devices.ts';
import { HttpError } from './errors.ts';
import { EventBus } from './events.ts';
import { registerAgentRoutes } from './http/agent.ts';
import { registerApi } from './http/api.ts';
import { Auth, sendError } from './http/auth.ts';
import { registerUi } from './ui/routes.ts';
import { AgentHub } from './hub.ts';
import { MediaRelay } from './media.ts';
import type { Settings } from './settings.ts';
import { Store } from './store.ts';
import { CONTROLLER_BUILD, CONTROLLER_VERSION } from './version.ts';
import { VideoServer } from './video.ts';
import { Detection, type DetectionOptions } from './detection.ts';
import { RecentEvents } from './recent.ts';

export { CONTROLLER_VERSION };

export interface Controller {
  app: FastifyInstance;
  settings: Settings;
  store: Store;
  bus: EventBus;
  /** Each panel's recent events and when someone was last seen (Decision 32). */
  recent: RecentEvents;
  hub: AgentHub;
  relay: MediaRelay;
  /** Live video for Homey; null if it is turned off. */
  video: VideoServer | null;
  /** Person detection for tablets that can't do it themselves. */
  detection: Detection;
  devices: DeviceService;
  artifacts: Artifacts;
  deployments: Deployments;
  auth: Auth;
  /** Long-lived responses (SSE, MJPEG) to end on shutdown. */
  streams: Set<import('node:http').ServerResponse>;
  /** Starts listening; resolves with the bound URL. */
  listen(): Promise<string>;
  close(): Promise<void>;
}

export function buildController(
  settings: Settings,
  opts: { logger?: boolean; detection?: DetectionOptions } = {},
): Controller {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: settings.logLevel },
    bodyLimit: 1024 * 1024,
    trustProxy: settings.trustProxy, // Decision 27
    // Agents, SSE and MJPEG viewers hold connections open; do not wait for them on shutdown.
    forceCloseConnections: true,
  });
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    },
  );

  // Uploads (updates) are streamed to disk; the route that takes them limits their size.
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
    done(null, payload);
  });

  const store = new Store(settings.dataDir);
  const bus = new EventBus();
  const recent = new RecentEvents(bus);
  const hub = new AgentHub(store, bus, settings, app.log);
  const relay = new MediaRelay(hub, settings, app.log);
  const video =
    settings.rtspPort === null ? null : new VideoServer(relay, store, settings, app.log);
  const detection = new Detection(store, bus, hub, relay, app.log, opts.detection);
  const devices = new DeviceService(store, settings);
  const artifacts = new Artifacts(store, settings);
  const deployments = new Deployments(store, bus, hub, settings, app.log);
  const auth = new Auth(store, settings);

  const c: Controller = {
    app,
    settings,
    store,
    bus,
    recent,
    hub,
    relay,
    video,
    detection,
    devices,
    artifacts,
    deployments,
    auth,
    streams: new Set(),
    async listen() {
      await video?.listen();
      await app.listen({ port: settings.port, host: settings.host });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : settings.port;
      return `http://127.0.0.1:${port}`;
    },
    async close() {
      await video?.close();
      detection.close();
      relay.close();
      deployments.close();
      hub.close();
      for (const res of c.streams) res.destroy();
      await app.close();
      artifacts.close();
      store.close();
    },
  };

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return sendError(reply, err);
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return sendError(
        reply,
        new HttpError(status, 'invalid_request', err instanceof Error ? err.message : String(err)),
      );
    }
    req.log.error({ err }, 'unhandled error');
    return sendError(reply, new HttpError(500, 'internal', 'internal error'));
  });
  app.setNotFoundHandler((req, reply) =>
    sendError(reply, new HttpError(404, 'not_found', `${req.method} ${req.url.split('?')[0]}`)),
  );

  app.server.on('upgrade', (req, socket, head) => {
    // Compared as text: `new URL` throws on a malformed target, and this listener has no catch.
    if ((req.url ?? '').split('?')[0] === '/agent/ws') hub.handleUpgrade(req, socket, head);
    else socket.destroy();
  });

  app.get('/healthz', () => ({
    ok: true,
    version: CONTROLLER_VERSION,
    build: CONTROLLER_BUILD,
  }));
  registerAgentRoutes(app, c);
  registerApi(app, c);
  registerUi(app, c);
  return c;
}
