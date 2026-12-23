import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { formatIssues, validateEnrollRequest } from '@panelkeeper/protocol';
import { NO_KEY } from '../artifacts.ts';
import { HttpError } from '../errors.ts';
import { agentWsUrl } from '../settings.ts';
import type { Controller } from '../app.ts';

/** Endpoints devices call (docs/03-controller.md §4). The WebSocket is wired in app.ts. */
export function registerAgentRoutes(app: FastifyInstance, c: Controller): void {
  app.post('/agent/enroll', async (req, reply) => {
    const parsed = validateEnrollRequest(req.body);
    if (!parsed.ok) throw new HttpError(400, 'invalid_request', formatIssues(parsed.errors));
    // A setup code is only made once there is a key, so this takes a key that was removed again.
    if (!c.artifacts.updateKey) throw new HttpError(409, 'no_signing_key', NO_KEY);
    const { deviceId, deviceSecret } = c.devices.enroll(parsed.value);
    return reply.code(201).send({
      deviceId,
      deviceSecret,
      artifactPublicKey: c.artifacts.updateKey,
      wsUrl: agentWsUrl(c.settings),
    });
  });

  app.get(
    '/agent/artifacts/:id/:filename',
    async (req: FastifyRequest<{ Params: { id: string; filename: string } }>, reply) => {
      const device = await c.hub.authenticate(req.headers.authorization);
      if (!device) throw new HttpError(401, 'unauthorized', 'not an enrolled device');
      const artifact = c.store.getArtifact(req.params.id);
      if (!artifact || artifact.platform !== device.platform)
        throw new HttpError(404, 'not_found', 'no such artifact');
      return reply
        .header('content-type', 'application/octet-stream')
        .header('content-length', artifact.size)
        .send(createReadStream(c.artifacts.path(artifact)));
    },
  );

  // For tablets that are being set up, so without credentials. Useless without a token.
  app.get('/agent/android/provision.apk', (_req, reply) => {
    const apk = c.artifacts.androidApp();
    if (!apk) throw new HttpError(404, 'not_available', 'no Android app has been uploaded yet');
    return reply
      .header('content-type', 'application/vnd.android.package-archive')
      .header('content-length', apk.size)
      .send(createReadStream(c.artifacts.path(apk)));
  });
}
