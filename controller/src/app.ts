import Fastify, { type FastifyInstance } from 'fastify';
import { AppDownloads } from './app-downloads.ts';
import { Artifacts } from './artifacts.ts';
import { Deployments } from './deployments.ts';
import { DeviceService } from './devices.ts';
import { HttpError } from './errors.ts';
import { EventBus } from './events.ts';
import { registerAgentRoutes } from './http/agent.ts';
import { registerApi } from './http/api.ts';
import { Auth, sendError, type Actor } from './http/auth.ts';
import { registerUi } from './ui/routes.ts';
import { AgentHub } from './hub.ts';
import { MediaRelay } from './media.ts';
import type { Settings } from './settings.ts';
import { Store } from './store.ts';
import { CONTROLLER_BUILD, CONTROLLER_VERSION } from './version.ts';
import { VideoServer } from './video.ts';
import { Detection, type DetectionOptions } from './detection.ts';
import { RecentEvents } from './recent.ts';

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
  /** Which tablets being set up have fetched the Android app (Decision 44). */
  appDownloads: AppDownloads;
  deployments: Deployments;
  auth: Auth;
  /** Long-lived responses (SSE, MJPEG) and who opened them, to end on shutdown, logout or revoke. */
  streams: Map<import('node:http').ServerResponse, Actor>;
  /** Ends the streams an API token or an admin session opened. */
  endStreams(owner: { tokenId: string } | { session: string }): void;
  /** Starts listening; resolves with the bound URL. */
  listen(): Promise<string>;
  close(): Promise<void>;
}

export function buildController(
  settings: Settings,
  opts: { logger?: boolean; detection?: DetectionOptions; now?: () => number } = {},
): Controller {
  const trusted = settings.trustProxy;
  const app = Fastify({
    logger: opts.logger === false ? false : { level: settings.logLevel },
    bodyLimit: 1024 * 1024,
    // Decisions 27 and 34. A number is that many proxy hops (Fastify's types lack the number form).
    trustProxy:
      typeof trusted === 'number' ? (_address: string, hop: number) => hop < trusted : trusted,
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

  // Behind a proxy without PK_TRUST_PROXY every client has the proxy's address, so the audit log
  // and the login limits (Decision 25) can't tell them apart. Say so once.
  if (settings.trustProxy === false) {
    let warned = false;
    app.addHook('onRequest', (req, _reply, done) => {
      if (!warned && req.headers['x-forwarded-for']) {
        warned = true;
        req.log.warn(
          'requests arrive through a proxy (X-Forwarded-For); set PK_TRUST_PROXY=true so the controller sees client addresses',
        );
      }
      done();
    });
  }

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
  // Ending an admin session (logout, expiry) closes the streams it opened.
  const auth = new Auth(store, settings, {
    onEnd: (session) => c.endStreams({ session }),
    ...(opts.now ? { now: opts.now } : {}),
  });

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
    appDownloads: new AppDownloads(),
    deployments,
    auth,
    streams: new Map(),
    endStreams(owner) {
      for (const [res, a] of c.streams) {
        const mine =
          'tokenId' in owner
            ? a.kind === 'api' && a.tokenId === owner.tokenId
            : a.kind === 'admin' && a.session === owner.session;
        if (mine) res.destroy();
      }
    },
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
      for (const res of c.streams.keys()) res.destroy();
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
