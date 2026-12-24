import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CLOCKS, type DeviceRow } from '../store.ts';
import { isOlderVersion } from '../deployments.ts';
import { NO_KEY } from '../artifacts.ts';
import { patchConfig, setupCodeLimits } from '../devices.ts';
import { HttpError } from '../errors.ts';
import { isPlainObject } from '../merge-patch.ts';
import { androidProvisioningQr, linuxInstallerValues, wifiSecurity } from '../provisioning.ts';
import { PROTOCOL_VERSION, type MediaSource } from '@panelkeeper/protocol';
import type { Controller } from '../app.ts';
import { CONTROLLER_VERSION } from '../version.ts';
import { agentWsUrl } from '../settings.ts';
import type { StoredEvent } from '../events.ts';
import { MIN_PASSWORD_LENGTH, actorName, type Actor } from './auth.ts';
import { registerToolApi } from './tool.ts';
import { checkAddress } from '../address-check.ts';

/** Bytes an event stream may have waiting for its reader before the controller hangs up. */
const SSE_MAX_BACKLOG = 4 * 1024 * 1024;

/** Fastify answers HEAD by running the GET handler, which for a stream would never end. */
const STREAM = { exposeHeadRoute: false };

type Req = FastifyRequest<{
  Params: Record<string, string>;
  Querystring: Record<string, string | undefined>;
}>;

const intParam = (
  v: string | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined => {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(400, 'invalid_request', `${name} must be an integer ${min}–${max}`);
  }
  return n;
};

/** REST + SSE + media API under /api/v1 (docs/03-controller.md §3). */
export function registerApi(app: FastifyInstance, c: Controller): void {
  const auth = (req: FastifyRequest, adminOnly = false): Actor =>
    c.auth.authenticate(req, { adminOnly });

  const deviceOr404 = (id: string): DeviceRow => {
    const d = c.store.getDevice(id);
    if (!d || d.revokedAt) throw new HttpError(404, 'not_found', 'no such device');
    return d;
  };

  const deviceJson = (d: DeviceRow, full = false) => {
    const cfg = c.store.getConfig(d.id);
    return {
      id: d.id,
      name: d.name,
      platform: d.platform,
      model: d.model,
      online: c.hub.isOnline(d.id),
      lastSeenAt: d.lastSeenAt,
      agentVersion: d.agentVersion,
      protocol: d.protocol,
      capabilities: d.capabilities,
      cameras: d.hello?.cameras ?? [],
      video: c.video !== null && d.capabilities.includes('camera'),
      display: d.hello?.display ?? null,
      os: d.hello?.os ?? null,
      state: c.store.getState(d.id),
      configVersion: cfg?.version ?? null,
      appliedConfigVersion: cfg?.appliedVersion ?? null,
      ...(full
        ? {
            config: cfg?.config ?? null,
            configErrors: cfg?.applyErrors ?? null,
            recentEvents: c.recent.list(d.id),
            lastPersonAt: c.recent.lastPersonAt(d.id),
          }
        : {}),
    };
  };

  app.get('/api/v1/info', async (req) => {
    auth(req);
    return {
      version: CONTROLLER_VERSION,
      protocol: PROTOCOL_VERSION,
      publicUrl: c.settings.publicUrl,
      wsUrl: agentWsUrl(c.settings),
      defaultTimezone: c.settings.defaultTimezone,
      defaultLocation: c.settings.defaultLocation,
      artifactPublicKey: c.artifacts.updateKey || null,
      androidSignatureChecksum: await c.artifacts.androidSignatureChecksum(),
      clock: c.store.clock,
      passwordInSettings: c.auth.passwordInSettings,
    };
  });

  app.patch('/api/v1/settings', (req: Req) => {
    auth(req, true);
    const { clock } = (req.body ?? {}) as { clock?: unknown };
    const known = CLOCKS.find((x) => x === clock);
    if (!known)
      throw new HttpError(400, 'invalid_request', `clock must be one of ${CLOCKS.join(', ')}`);
    c.store.clock = known;
    c.store.audit({ actor: 'admin', action: 'settings.patch', params: { clock: known } });
    return { clock: known };
  });

  app.post('/api/v1/admin-password', async (req, reply) => {
    auth(req, true);
    if (c.auth.passwordInSettings)
      throw new HttpError(409, 'in_settings', 'the password is set in PK_ADMIN_PASSWORD_HASH');
    const { current, password } = (req.body ?? {}) as { current?: unknown; password?: unknown };
    if (typeof current !== 'string' || typeof password !== 'string')
      throw new HttpError(400, 'invalid_request', 'current and password must be text');
    const result = await c.auth.changePassword(req, current, password);
    if ('failed' in result) {
      if (result.failed === 'wait')
        throw new HttpError(429, 'wait', `too many wrong passwords; wait ${result.seconds} s`);
      if (result.failed === 'busy')
        throw new HttpError(503, 'busy', 'too many login attempts at once; try again in a minute');
      if (result.failed === 'short')
        throw new HttpError(
          400,
          'password_too_short',
          `use at least ${MIN_PASSWORD_LENGTH} characters`,
        );
      c.store.audit({ actor: 'admin', action: 'login.failed', params: { ip: req.ip } });
      throw new HttpError(403, 'wrong_password', 'the current password is wrong');
    }
    c.store.audit({ actor: 'admin', action: 'admin-password.set', params: { ip: req.ip } });
    return reply.header('set-cookie', result.cookies).code(204).send();
  });

  /** Whether tablets will reach the controller at `PK_PUBLIC_URL` (Decision 42). */
  app.get('/api/v1/address-check', async (req) => {
    auth(req, true);
    return {
      ...(await checkAddress(agentWsUrl(c.settings))),
      // A proxy in front that the controller isn't told about: every client looks like the proxy.
      untrustedProxy:
        c.settings.trustProxy === false && req.headers['x-forwarded-for'] !== undefined,
    };
  });

  registerToolApi(app, c);

  // ---------------------------------------------------------------- devices

  app.get('/api/v1/devices', (req) => {
    auth(req);
    return { devices: c.store.listDevices().map((d) => deviceJson(d)) };
  });

  app.get('/api/v1/devices/:id', (req: Req) => {
    auth(req);
    return deviceJson(deviceOr404(req.params.id!), true);
  });

  app.patch('/api/v1/devices/:id', (req: Req) => {
    const actor = auth(req);
    const d = deviceOr404(req.params.id!);
    const body = req.body as { name?: unknown } | null;
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 64)
      throw new HttpError(400, 'invalid_request', 'name must be 1–64 characters');
    c.store.renameDevice(d.id, name);
    c.hub.pushConfig(d.id); // the tablet's own screens show the name
    c.store.audit({
      actor: actorName(actor),
      deviceId: d.id,
      action: 'device.rename',
      params: { name },
    });
    return deviceJson(c.store.getDevice(d.id)!);
  });

  app.delete('/api/v1/devices/:id', (req: Req, reply) => {
    const actor = auth(req);
    const d = deviceOr404(req.params.id!);
    c.store.revokeDevice(d.id);
    c.deployments.removed(d.id);
    c.hub.disconnect(d.id, 'revoked');
    c.recent.forget(d.id);
    // One that was offline has no connection whose end would tell anyone.
    c.bus.publish({ type: 'device.removed', deviceId: d.id, data: {} });
    c.store.audit({ actor: actorName(actor), deviceId: d.id, action: 'device.revoke' });
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- config

  const configJson = (id: string) => {
    const row = c.store.getConfig(id)!;
    return {
      configVersion: row.version,
      config: c.hub.named(id, row.config),
      appliedVersion: row.appliedVersion,
      applyErrors: row.applyErrors,
      updatedAt: row.updatedAt,
    };
  };

  /** Applies a merge patch, bumps the version and pushes it if the device is online. */
  const updateConfig = (deviceId: string, patch: unknown, actor: Actor) => {
    const row = c.store.getConfig(deviceId)!;
    const next = patchConfig(row.config, patch);
    // Remote commands run anything on the tablet: only the admin turns them on (Decision 26).
    for (const key of ['execAllowed', 'execAsRoot'] as const) {
      if (actor.kind !== 'admin' && next.linux[key] && !row.config.linux[key])
        throw new HttpError(403, 'forbidden', `only the admin can turn on linux.${key}`);
    }
    c.store.putConfig(deviceId, row.version + 1, next);
    c.store.audit({ actor: actorName(actor), deviceId, action: 'config.patch', params: patch });
    c.hub.pushConfig(deviceId);
  };

  app.get('/api/v1/devices/:id/config', (req: Req) => {
    auth(req);
    return configJson(deviceOr404(req.params.id!).id);
  });

  app.patch('/api/v1/devices/:id/config', (req: Req) => {
    const actor = auth(req);
    const d = deviceOr404(req.params.id!);
    updateConfig(d.id, req.body, actor);
    return configJson(d.id);
  });

  // ---------------------------------------------------------------- commands

  app.post('/api/v1/devices/:id/commands', async (req: Req) => {
    const actor = auth(req);
    const d = deviceOr404(req.params.id!);
    const body = req.body as { name?: unknown; params?: unknown; timeoutMs?: unknown } | null;
    if (typeof body?.name !== 'string')
      throw new HttpError(400, 'invalid_request', 'name is required');
    if (body.name === 'system.exec' && actor.kind !== 'admin')
      throw new HttpError(403, 'forbidden', 'only the admin can send system.exec');
    const params = body.params ?? {};
    if (!isPlainObject(params))
      throw new HttpError(400, 'invalid_request', 'params must be an object');
    const timeoutMs =
      body.timeoutMs === undefined
        ? undefined
        : intParam(
            typeof body.timeoutMs === 'number' ? String(body.timeoutMs) : 'x',
            'timeoutMs',
            100,
            120_000,
          );

    const outcome = await c.hub.command(d.id, body.name, params, {
      timeoutMs,
      actor: actorName(actor),
    });
    // `persist: true` makes the change the new desired config (docs/01-architecture.md).
    if (outcome.ok && params.persist === true) {
      if (body.name === 'display.setBrightness') {
        updateConfig(d.id, { display: { brightness: params.value } }, actor);
      } else if (body.name === 'kiosk.loadUrl') {
        updateConfig(d.id, { kiosk: { url: params.url } }, actor);
      }
    }
    return outcome;
  });

  // ---------------------------------------------------------------- media

  /** Names the default camera, so viewers with and without `cameraId` share one stream. */
  const cameraId = (req: Req, d: DeviceRow, source: MediaSource) =>
    source === 'camera' ? req.query.cameraId || d.hello?.cameras[0]?.id : undefined;

  const pictureOptions = (req: Req, d: DeviceRow, source: MediaSource) => ({
    maxWidth: intParam(req.query.maxWidth, 'maxWidth', 16, 7680),
    quality: intParam(req.query.quality, 'quality', 1, 100),
    cameraId: cameraId(req, d, source),
  });

  const snapshot = async (req: Req, reply: FastifyReply, source: MediaSource) => {
    auth(req);
    const d = deviceOr404(req.params.id!);
    const shot = await c.relay.snapshot(d.id, source, pictureOptions(req, d, source));
    return reply
      .header('content-type', 'image/jpeg')
      .header('cache-control', 'no-store')
      .header('x-captured-at', new Date(shot.capturedAt).toISOString())
      .send(shot.jpeg);
  };

  app.get('/api/v1/devices/:id/screen.jpg', (req: Req, reply) => snapshot(req, reply, 'screen'));
  app.get('/api/v1/devices/:id/camera.jpg', (req: Req, reply) => snapshot(req, reply, 'camera'));

  const mjpeg = async (req: Req, reply: FastifyReply, source: MediaSource) => {
    const actor = auth(req);
    const d = deviceOr404(req.params.id!);
    const opts = {
      fps: intParam(req.query.fps, 'fps', 1, 15),
      ...pictureOptions(req, d, source),
    };
    const res = reply.raw;
    const boundary = 'pkframe';
    let ready = false; // frames are dropped until the response headers are out
    let closed = false;
    // Starting a stream takes a round trip to the tablet; the viewer may leave meanwhile.
    let gone = false;
    const onGone = () => (gone = true);
    res.once('close', onGone);
    const end = () => {
      if (closed) return;
      closed = true;
      // Before the headers are out, the failed start answers with its error instead.
      if (ready) res.end();
    };
    let unwatch: () => void;
    try {
      unwatch = await c.relay.watch(
        d.id,
        source,
        opts,
        (jpeg) => {
          if (!ready || closed || res.writableLength > 1024 * 1024) return; // slow viewer: drop frames
          res.write(
            `--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
          );
          res.write(jpeg);
          res.write('\r\n');
        },
        end,
        actorName(actor),
      );
    } finally {
      res.off('close', onGone);
    }
    if (gone || res.destroyed) {
      reply.hijack();
      unwatch();
      return;
    }
    if (closed) {
      unwatch();
      throw new HttpError(502, 'failed', 'the stream ended as it started');
    }
    reply.hijack();
    res.writeHead(200, {
      'content-type': `multipart/x-mixed-replace; boundary=${boundary}`,
      'cache-control': 'no-store',
      connection: 'close',
      'x-accel-buffering': 'no', // nginx would hold the pictures back
    });
    ready = true;
    c.streams.set(res, actor);
    res.on('close', () => {
      closed = true;
      c.streams.delete(res);
      unwatch();
    });
  };

  app.get('/api/v1/devices/:id/screen.mjpeg', STREAM, (req: Req, reply) =>
    mjpeg(req, reply, 'screen'),
  );
  app.get('/api/v1/devices/:id/camera.mjpeg', STREAM, (req: Req, reply) =>
    mjpeg(req, reply, 'camera'),
  );

  /** An RTSP address for live video from a camera (docs/03-controller.md Decision 23). */
  app.post('/api/v1/devices/:id/video', (req: Req) => {
    const actor = auth(req);
    if (!c.video) throw new HttpError(404, 'video_off', 'live video is turned off');
    const d = deviceOr404(req.params.id!);
    if (!c.hub.isOnline(d.id)) throw new HttpError(409, 'device_offline', 'device is offline');
    const cameras = d.capabilities.includes('camera') ? (d.hello?.cameras ?? []) : [];
    if (!cameras.length) throw new HttpError(400, 'not_supported', 'device has no camera');
    const wanted = (req.body as { cameraId?: unknown } | null)?.cameraId;
    const camera = wanted === undefined ? cameras[0] : cameras.find((x) => x.id === wanted);
    if (!camera) throw new HttpError(400, 'invalid_params', 'no such camera');
    return { url: c.video.url(d.id, camera.id, actorName(actor)) };
  });

  // ---------------------------------------------------------------- events (SSE)

  app.get('/api/v1/events', STREAM, (req: Req, reply) => {
    const actor = auth(req);
    const res = reply.raw;
    reply.hijack();
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const write = ({ id, ts, event }: StoredEvent) => {
      const data = { deviceId: event.deviceId, ts, ...event.data };
      // A reader that stopped reading would make us hold every event for it. Hang up instead:
      // it reconnects with Last-Event-ID and catches up from the bus's history, or resyncs.
      if (res.writableLength > SSE_MAX_BACKLOG) res.destroy();
      else res.write(`id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const lastId = req.headers['last-event-id'];
    if (typeof lastId === 'string' && lastId) {
      const missed = c.bus.since(lastId);
      if (missed === null) res.write(`id: ${c.bus.lastId}\nevent: resync\ndata: {}\n\n`);
      else for (const e of missed) write(e);
    } else {
      // The id alone is no event, but a client that drops before the first one resumes from it.
      res.write(`: connected\nid: ${c.bus.lastId}\n\n`);
    }
    const unsubscribe = c.bus.subscribe(write);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
    c.streams.set(res, actor);
    res.on('close', () => {
      c.streams.delete(res);
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // ---------------------------------------------------------------- enrollment tokens

  app.post('/api/v1/enrollment-tokens', async (req: Req) => {
    const actor = auth(req);
    const body = (req.body ?? {}) as {
      label?: unknown;
      platform?: unknown;
      ttlHours?: unknown;
      maxUses?: unknown;
      wifi?: { ssid?: unknown; password?: unknown; security?: unknown };
    };
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (!label || label.length > 64)
      throw new HttpError(400, 'invalid_request', 'label must be 1–64 characters');
    if (body.platform !== 'linux' && body.platform !== 'android') {
      throw new HttpError(400, 'invalid_request', 'platform must be linux or android');
    }
    // The Wi-Fi password only lives in this response's QR code; it is never stored.
    const wifi = {
      ssid: typeof body.wifi?.ssid === 'string' ? body.wifi.ssid : undefined,
      password: typeof body.wifi?.password === 'string' ? body.wifi.password : undefined,
      security: typeof body.wifi?.security === 'string' ? body.wifi.security : undefined,
    };
    // Checked before the code is made, so a refused request leaves none behind.
    if (body.platform === 'android' && wifi.ssid && !wifiSecurity(wifi))
      throw new HttpError(400, 'invalid_request', 'wifi.security must be WPA, WEP or NONE');
    // The tablet couldn't join, after the Linux installer has erased it.
    if (!c.artifacts.updateKey) throw new HttpError(409, 'no_signing_key', NO_KEY);
    const limits = setupCodeLimits(body);
    const created = c.devices.createEnrollmentToken({ label, platform: body.platform, ...limits });
    c.store.audit({
      actor: actorName(actor),
      action: 'enrollment-token.create',
      params: { label, platform: body.platform, ...limits },
    });
    const result: Record<string, unknown> = {
      id: created.id,
      token: created.token,
      expiresAt: created.expiresAt,
    };
    if (body.platform === 'linux') {
      result.linux = linuxInstallerValues(c.settings, created.token, label);
    } else {
      const checksum = await c.artifacts.androidSignatureChecksum();
      result.androidQr = await androidProvisioningQr(c.settings, checksum, created, label, wifi);
    }
    return result;
  });

  app.get('/api/v1/enrollment-tokens', (req) => {
    auth(req);
    const tokens = c.store.listEnrollmentTokens();
    return { tokens: tokens.map((t) => ({ ...t, appDownload: c.appDownloads.get(t.id) })) };
  });

  app.delete('/api/v1/enrollment-tokens/:id', (req: Req, reply) => {
    const actor = auth(req);
    const deleted = c.store.deleteEnrollmentToken(req.params.id!);
    if (!deleted) throw new HttpError(404, 'not_found', 'no such enrollment token');
    c.store.audit({
      actor: actorName(actor),
      action: 'enrollment-token.delete',
      params: { label: deleted.label, platform: deleted.platform, useCount: deleted.useCount },
    });
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- updates

  app.post('/api/v1/artifacts', async (req, reply) => {
    const actor = auth(req);
    if (!(req.body instanceof Readable))
      throw new HttpError(400, 'invalid_request', 'send the file as application/octet-stream');
    const artifact = await c.artifacts.upload(req.body);
    const { id, platform, version, size } = artifact;
    c.store.audit({
      actor: actorName(actor),
      action: 'artifact.upload',
      params: { id, platform, version, size },
    });
    return reply.code(201).send(artifact);
  });

  app.get('/api/v1/artifacts', (req) => {
    auth(req);
    return { artifacts: c.store.listArtifacts() };
  });

  app.delete('/api/v1/artifacts/:id', async (req: Req, reply) => {
    const actor = auth(req);
    const artifact = c.store.getArtifact(req.params.id!);
    if (!artifact) throw new HttpError(404, 'not_found', 'no such update');
    const busy = c.store.openDeployments().some((d) => d.artifactId === artifact.id);
    if (busy) throw new HttpError(409, 'in_use', 'a tablet is waiting for this update');
    await c.artifacts.delete(artifact);
    c.store.audit({
      actor: actorName(actor),
      action: 'artifact.delete',
      params: { platform: artifact.platform, version: artifact.version },
    });
    return reply.code(204).send();
  });

  app.post('/api/v1/deployments', (req, reply) => {
    const actor = auth(req);
    const body = (req.body ?? {}) as { artifactId?: unknown; deviceIds?: unknown };
    const artifact =
      typeof body.artifactId === 'string' ? c.store.getArtifact(body.artifactId) : null;
    if (!artifact) throw new HttpError(404, 'not_found', 'no such update');
    let ids: string[];
    if (body.deviceIds === `all-${artifact.platform}`) {
      ids = c.store
        .listDevices()
        .filter((d) => d.platform === artifact.platform)
        .map((d) => d.id);
    } else if (Array.isArray(body.deviceIds) && body.deviceIds.length) {
      ids = [...new Set(body.deviceIds.map(String))];
    } else {
      throw new HttpError(
        400,
        'invalid_request',
        `deviceIds must be a list of devices or "all-${artifact.platform}"`,
      );
    }
    for (const id of ids) {
      const d = deviceOr404(id);
      if (d.platform !== artifact.platform)
        throw new HttpError(400, 'invalid_request', `${d.name} is not ${artifact.platform}`);
      // Going back to an older release can bring back what a newer one fixed (Decision 29).
      if (
        actor.kind !== 'admin' &&
        d.agentVersion &&
        isOlderVersion(artifact.version, d.agentVersion)
      )
        throw new HttpError(
          403,
          'forbidden',
          `${d.name} runs ${d.agentVersion}; only the admin may install the older ${artifact.version}`,
        );
    }
    const deployments = c.deployments.create(artifact.id, ids);
    for (const d of deployments) {
      c.store.audit({
        actor: actorName(actor),
        deviceId: d.deviceId,
        action: 'deployment.create',
        params: { version: d.version },
      });
    }
    return reply.code(201).send({ deployments });
  });

  app.get('/api/v1/deployments', (req) => {
    auth(req);
    return { deployments: c.store.listDeployments() };
  });

  app.delete('/api/v1/deployments/:id', (req: Req, reply) => {
    const actor = auth(req);
    const d = c.store.getDeployment(req.params.id!);
    if (!d) throw new HttpError(404, 'not_found', 'no such deployment');
    c.deployments.cancel(d);
    c.store.audit({
      actor: actorName(actor),
      deviceId: d.deviceId,
      action: 'deployment.cancel',
      params: { version: d.version },
    });
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- audit

  app.get('/api/v1/audit', (req: Req) => {
    auth(req);
    return {
      entries: c.store.listAudit({
        deviceId: req.query.deviceId || undefined,
        limit: intParam(req.query.limit, 'limit', 1, 1000),
      }),
    };
  });

  // ---------------------------------------------------------------- API tokens (admin only)

  app.post('/api/v1/api-tokens', (req: Req) => {
    auth(req, true);
    const body = req.body as { name?: unknown } | null;
    const created = c.devices.createApiToken(typeof body?.name === 'string' ? body.name : '');
    c.store.audit({
      actor: 'admin',
      action: 'api-token.create',
      params: { id: created.id, name: body?.name },
    });
    return created;
  });

  app.get('/api/v1/api-tokens', (req) => {
    auth(req, true);
    return { tokens: c.store.listApiTokens() };
  });

  app.delete('/api/v1/api-tokens/:id', (req: Req, reply) => {
    auth(req, true);
    if (!c.store.revokeApiToken(req.params.id!))
      throw new HttpError(404, 'not_found', 'no such token');
    c.endStreams({ tokenId: req.params.id! });
    c.store.audit({ actor: 'admin', action: 'api-token.revoke', params: { id: req.params.id } });
    return reply.code(204).send();
  });
}
