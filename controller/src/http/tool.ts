import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Platform } from '@panelkeeper/protocol';
import type { TokenInfo } from 'keeperkit/auth';
import type { Controller } from '../app.ts';
import { NO_KEY } from '../artifacts.ts';
import { setupCodeLimits } from '../devices.ts';
import { HttpError } from '../errors.ts';
import { linuxInstallerValues } from '../provisioning.ts';
import { CONTROLLER_VERSION } from '../version.ts';

/**
 * What a run of the tablet tool is for: signing and uploading the tablets' software, or building
 * the USB installer of one Linux panel (Decision 41).
 */
export type ToolJob =
  | { job: 'software'; platforms: Platform[] }
  | { job: 'stick'; label: string; ttlHours: number; maxUses: number };

const PLATFORMS: Platform[] = ['android', 'linux'];

/** The command the admin page shows. `${PWD}` works in PowerShell as well as in sh. */
export const toolCommand = (image: string, publicUrl: string, code: string) =>
  `docker run --rm -it -v "\${PWD}:/work" ${image} ${publicUrl} ${code}`;

/** The endpoints of the tablet tool (tools/tablets), and the one that makes its one-time code. */
export function registerToolApi(app: FastifyInstance, c: Controller): void {
  /** The tool's own code, or 401. It opens nothing but the routes here. */
  const tool = (req: FastifyRequest): { info: TokenInfo; job: ToolJob } => {
    const info = c.store.tokens.fromRequest(req.raw, { kind: 'tool' });
    if (!info)
      throw new HttpError(
        401,
        'unauthorized',
        'this command was used already or is over a day old; get a new one from the admin page',
      );
    return { info, job: JSON.parse(info.subject!) as ToolJob };
  };

  app.post('/api/v1/tool-codes', (req) => {
    c.auth.authenticate(req, { adminOnly: true });
    const body = (req.body ?? {}) as Record<string, unknown>;
    let job: ToolJob;
    if (body.job === 'stick') {
      const label = typeof body.label === 'string' ? body.label.trim() : '';
      if (!label || label.length > 64)
        throw new HttpError(400, 'invalid_request', 'label must be 1–64 characters');
      job = { job: 'stick', label, ...setupCodeLimits(body) };
    } else if (body.job === 'software') {
      const wanted = Array.isArray(body.platforms) ? body.platforms : [];
      const platforms = PLATFORMS.filter((p) => wanted.includes(p));
      if (!platforms.length)
        throw new HttpError(400, 'invalid_request', 'platforms must list android, linux or both');
      job = { job: 'software', platforms };
    } else {
      throw new HttpError(400, 'invalid_request', 'job must be software or stick');
    }
    const { token, info } = c.store.tokens.create({
      kind: 'tool',
      name: job.job === 'stick' ? job.label : job.platforms.join(' and '),
      subject: JSON.stringify(job),
    });
    c.store.audit({ actor: 'admin', action: 'tool-code.create', params: job });
    return {
      token,
      expiresAt: info.expiresAt,
      command: toolCommand(c.settings.tabletToolImage, c.settings.publicUrl, token),
    };
  });

  app.get('/api/v1/tool', async (req) => {
    const { job } = tool(req);
    return {
      ...job,
      version: CONTROLLER_VERSION,
      timezone: c.settings.defaultTimezone,
      updateKey: c.artifacts.updateKey || null,
      // Tablets only take an app signed with the certificate they know.
      androidCertificate: (await c.artifacts.androidCertificate()) || null,
    };
  });

  app.put('/api/v1/tool/key', (req) => {
    tool(req);
    const { publicKey } = (req.body ?? {}) as { publicKey?: unknown };
    const known = c.artifacts.updateKey;
    c.artifacts.trustKey(String(publicKey));
    const { updateKey } = c.artifacts;
    if (!known) c.store.audit({ actor: 'tool', action: 'update-key.set', params: { updateKey } });
    return { updateKey };
  });

  app.post('/api/v1/tool/updates', async (req, reply) => {
    const { job } = tool(req);
    if (job.job !== 'software') throw new HttpError(403, 'forbidden', 'this code is for a stick');
    if (!(req.body instanceof Readable))
      throw new HttpError(400, 'invalid_request', 'send the file as application/octet-stream');
    const { id, platform, version, size } = await c.artifacts.upload(req.body);
    c.store.audit({
      actor: 'tool',
      action: 'artifact.upload',
      params: { id, platform, version, size },
    });
    return reply.code(201).send({ platform, version });
  });

  /** The setup code for the stick, made only now: it lasts from when the image is ready. */
  app.post('/api/v1/tool/setup-code', (req) => {
    const { info, job } = tool(req);
    if (job.job !== 'stick') throw new HttpError(403, 'forbidden', 'this code is for software');
    if (!c.artifacts.updateKey) throw new HttpError(409, 'no_signing_key', NO_KEY);
    c.store.tokens.revoke(info.id);
    const { label, ttlHours, maxUses } = job;
    const created = c.devices.createEnrollmentToken({
      label,
      platform: 'linux',
      ttlHours,
      maxUses,
    });
    c.store.audit({
      actor: 'tool',
      action: 'enrollment-token.create',
      params: { label, platform: 'linux', ttlHours, maxUses },
    });
    return {
      expiresAt: created.expiresAt,
      linux: linuxInstallerValues(c.settings, created.token, label),
    };
  });

  /** The tool is finished: its code ends. */
  app.delete('/api/v1/tool', (req, reply) => {
    c.store.tokens.revoke(tool(req).info.id);
    return reply.code(204).send();
  });
}
