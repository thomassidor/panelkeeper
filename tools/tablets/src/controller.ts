import type { Platform } from '@panelkeeper/protocol';
import { Problem } from './problem.ts';

/** What the code in the command is for, as `GET /api/v1/tool` says. */
export type Job = {
  version: string;
  timezone: string;
  /** The public key the controller already trusts. */
  updateKey: string | null;
  /** The certificate its Android app is signed with. */
  androidCertificate: string | null;
} & ({ job: 'software'; platforms: Platform[] } | { job: 'stick'; label: string });

const REACH: [RegExp, string][] = [
  [/ENOTFOUND|EAI_AGAIN/, 'This computer can’t find that name. Is it on the same network?'],
  [
    /CERT|SELF_SIGNED|UNABLE_TO|ALTNAME/,
    'Its certificate isn’t one that programs trust, so the tablets won’t trust it either. Use one from a public authority, such as Let’s Encrypt.',
  ],
  [/ECONNREFUSED|TIMEDOUT|TIMEOUT|UNREACH/, 'Nothing answers there. Is the controller running?'],
];

/** The controller's side of the tool, opened with the one-time code from the command. */
export class Controller {
  readonly url: string;
  private readonly code: string;

  constructor(url: string, code: string) {
    this.url = url.replace(/\/+$/, '');
    this.code = code;
  }

  private async call<T>(method: string, path: string, body?: Buffer | object): Promise<T> {
    const raw = Buffer.isBuffer(body);
    let res: Response;
    try {
      res = await fetch(`${this.url}/api/v1/tool${path}`, {
        method,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${this.code}`,
          ...(body
            ? { 'content-type': raw ? 'application/octet-stream' : 'application/json' }
            : {}),
        },
        body: raw ? new Uint8Array(body) : body && JSON.stringify(body),
      });
    } catch (err) {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const why = cause?.code ?? cause?.message ?? (err as Error).message;
      const hint = REACH.find(([pattern]) => pattern.test(why))?.[1] ?? '';
      throw new Problem(`Can’t reach ${this.url} (${why}). ${hint}`.trim());
    }
    if (!res.ok) {
      const json = (await res.json().catch(() => null)) as {
        error?: { code?: string; message?: string };
      } | null;
      throw new Problem(
        `The controller says: ${json?.error?.message ?? `HTTP ${res.status}`}.`,
        json?.error?.code,
      );
    }
    return (res.status === 204 ? null : await res.json()) as T;
  }

  job = () => this.call<Job>('GET', '');
  /** Makes the controller trust updates signed with the key, if it trusts none yet. */
  trust = (publicKey: string) => this.call('PUT', '/key', { publicKey });
  /** The setup code and the other values for a stick. Ends the tool's own code. */
  setupCode = () => this.call<{ linux: Record<string, string> }>('POST', '/setup-code');
  done = () => this.call('DELETE', '');

  /** Uploads a `.pkupdate` file; false if the controller has that version already. */
  async upload(file: Buffer): Promise<boolean> {
    try {
      await this.call('POST', '/updates', file);
      return true;
    } catch (err) {
      if (err instanceof Problem && err.code === 'exists') return false;
      throw err;
    }
  }
}
