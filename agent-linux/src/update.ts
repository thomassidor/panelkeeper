import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CommandError, type Credentials } from '@panelkeeper/agent-core';
import type { CommandParams } from '@panelkeeper/protocol';
import type { Paths } from './paths.ts';
import { readJson } from './persist.ts';

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** The updater restarts us, or reports failure, well within this. */
const HANDOVER_TIMEOUT_MS = 5 * 60_000;

export type UpdateParams = CommandParams<'agent.update'>;

/** What update.py leaves in /var/lib/panelkeeper-updater/result.json. */
interface UpdateResult {
  id: string;
  version: string;
  ok: boolean;
  error: string | null;
}

/**
 * The agent's side of updates (docs/04-agent-linux.md, Decision 18). The agent can't install
 * anything: it downloads the package and asks the root-owned updater (update.py), which checks
 * the signature itself, installs, and goes back if this agent's next version doesn't connect.
 */
export class UpdateClient {
  private readonly opts: {
    paths: Paths;
    controllerUrl: string;
    credentials: () => Credentials | undefined;
    pollMs?: number;
  };
  private busy = false;

  constructor(opts: UpdateClient['opts']) {
    this.opts = opts;
  }

  private state(name: string): string {
    return join(this.opts.paths.state, name);
  }

  /** Whether this tablet has the updater. */
  async available(): Promise<boolean> {
    return access(join(this.opts.paths.opt, 'lib/update.py')).then(
      () => true,
      () => false,
    );
  }

  /** Downloads an update and hands it to the updater, which restarts the agent soon after. */
  async update(p: UpdateParams, onFailure: () => void): Promise<void> {
    if (this.busy) throw new CommandError('busy', 'already updating');
    this.busy = true;
    try {
      await this.download(p);
      const before = (await this.result())?.id;
      await writeFile(
        this.state('update-request.json.tmp'),
        JSON.stringify({ version: p.version, sha256: p.sha256, signature: p.signature }),
      );
      await rename(this.state('update-request.json.tmp'), this.state('update-request.json'));
      void this.awaitFailure(before, onFailure);
    } catch (err) {
      this.busy = false;
      throw err;
    }
  }

  private async download(p: UpdateParams): Promise<void> {
    const creds = this.opts.credentials();
    const url = new URL(p.url);
    // The request carries this device's secret, so it only ever goes to its own controller.
    if (!creds || url.origin !== new URL(this.opts.controllerUrl).origin)
      throw new CommandError('invalid_params', 'the update is not on this controller');
    const partial = this.state('update.tar.gz.partial');
    const hash = createHash('sha256');
    try {
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${creds.deviceId}:${creds.deviceSecret}` },
        redirect: 'error',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status})`);
      await pipeline(
        Readable.fromWeb(res.body),
        new Transform({
          transform(chunk: Buffer, _enc, done) {
            hash.update(chunk);
            done(null, chunk);
          },
        }),
        createWriteStream(partial, { mode: 0o600 }),
      );
      if (hash.digest('hex') !== p.sha256) throw new Error('the download is damaged');
      await rename(partial, this.state('update.tar.gz'));
    } finally {
      await rm(partial, { force: true });
    }
  }

  /** Waits for the updater to refuse. If it doesn't, it restarts us. */
  private async awaitFailure(before: string | undefined, onFailure: () => void): Promise<void> {
    const end = Date.now() + HANDOVER_TIMEOUT_MS;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 1000).unref());
      if ((await this.result())?.id === before) continue;
      onFailure();
      break;
    }
    this.busy = false;
  }

  /** Tells the updater that the controller let this version in, so it must not go back. */
  async accepted(version: string): Promise<void> {
    await writeFile(this.state('running.json.tmp'), JSON.stringify({ version }));
    await rename(this.state('running.json.tmp'), this.state('running.json'));
  }

  private result(): Promise<UpdateResult | null> {
    return readJson<UpdateResult>(join(this.opts.paths.updater, 'result.json'));
  }

  /** The last update's failure, unless it was already reported. */
  async unreportedFailure(): Promise<{ id: string; version: string; error: string } | null> {
    const r = await this.result();
    if (!r || r.ok) return null;
    const reported = await readJson<{ id: string }>(this.state('update-reported.json'));
    if (reported?.id === r.id) return null;
    return { id: r.id, version: r.version, error: r.error ?? 'unknown reason' };
  }

  async markReported(id: string): Promise<void> {
    await writeFile(this.state('update-reported.json'), JSON.stringify({ id }));
  }
}
