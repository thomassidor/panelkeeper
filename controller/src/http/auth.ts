import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { tokenHash, verifySecret } from '../crypto.ts';
import { HttpError } from '../errors.ts';
import type { Settings } from '../settings.ts';
import type { Store } from '../store.ts';

export const SESSION_COOKIE = 'pk_session';
const SESSION_TTL_MS = 30 * 24 * 3_600_000;

/** Who is calling: the admin (browser session) or an API token. Recorded in the audit log. */
export type Actor =
  | { kind: 'admin'; name: 'admin'; session: string }
  | { kind: 'api'; name: string; tokenId: string };

export function actorName(a: Actor): string {
  return a.kind === 'admin' ? 'admin' : `api:${a.name}`;
}

/** A new session, a wrong password, or too many logins already waiting their turn. */
export type LoginResult = { session: string } | { failed: 'wrong' | 'busy' };

/** Logins waiting for their turn, beyond which more are refused outright. */
const LOGIN_QUEUE = 8;
/** Of those, how many one client address may hold, so one address can't lock the admin out. */
const LOGIN_QUEUE_PER_CLIENT = 2;
const LOGIN_MAX_DELAY_MS = 30_000;

/**
 * Admin sessions live in memory: a controller restart logs the admin out, which is fine for a
 * single-user tool and keeps session secrets out of the database.
 */
export class Auth {
  private readonly sessions = new Map<string, number>();
  private readonly store: Store;
  private readonly settings: Settings;
  private readonly loginDelayMs: number;
  /** Logins take turns (Decision 25), so guesses can't run in parallel. */
  private loginTurn: Promise<unknown> = Promise.resolve();
  private loginsWaiting = 0;
  private readonly waitingByClient = new Map<string, number>();
  private failures = 0;

  constructor(store: Store, settings: Settings, opts: { loginDelayMs?: number } = {}) {
    this.store = store;
    this.settings = settings;
    this.loginDelayMs = opts.loginDelayMs ?? 1000;
  }

  get loginEnabled(): boolean {
    return this.settings.adminPasswordHash !== '';
  }

  /**
   * One password check at a time. Each wrong password holds the next login back for longer
   * (1 s, 2 s, 4 s … up to 30 s) until the right one is given. The delay doesn't depend on the
   * client address, so it works the same behind any proxy; the address only limits how many of
   * the waiting logins one client may hold.
   */
  login(password: string, client = ''): Promise<LoginResult> {
    const mine = this.waitingByClient.get(client) ?? 0;
    if (this.loginsWaiting >= LOGIN_QUEUE || mine >= LOGIN_QUEUE_PER_CLIENT) {
      return Promise.resolve({ failed: 'busy' });
    }
    this.loginsWaiting++;
    this.waitingByClient.set(client, mine + 1);
    const turn = this.loginTurn.then(() => this.checkPassword(password));
    this.loginTurn = turn.catch(() => undefined);
    return turn.finally(() => {
      this.loginsWaiting--;
      const left = this.waitingByClient.get(client)! - 1;
      if (left > 0) this.waitingByClient.set(client, left);
      else this.waitingByClient.delete(client);
    });
  }

  private async checkPassword(password: string): Promise<LoginResult> {
    if (this.loginEnabled && (await verifySecret(password, this.settings.adminPasswordHash))) {
      this.failures = 0;
      const id = randomBytes(32).toString('base64url');
      this.sessions.set(id, Date.now() + SESSION_TTL_MS);
      return { session: id };
    }
    this.failures++;
    const delay = Math.min(this.loginDelayMs * 2 ** (this.failures - 1), LOGIN_MAX_DELAY_MS);
    await new Promise((r) => setTimeout(r, delay));
    return { failed: 'wrong' };
  }

  logout(sessionId: string | undefined): void {
    if (sessionId) this.sessions.delete(sessionId);
  }

  hasSession(req: FastifyRequest): boolean {
    const id = readCookie(req, SESSION_COOKIE);
    if (!id) return false;
    const expires = this.sessions.get(id);
    if (!expires || expires < Date.now()) {
      this.sessions.delete(id);
      return false;
    }
    return true;
  }

  sessionCookie(id: string): string {
    const secure = this.settings.publicUrl.startsWith('https:') ? '; Secure' : '';
    return `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`;
  }

  clearCookie(): string {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  /**
   * Resolves the caller from `Authorization: Bearer pk_api_…` or the admin session cookie.
   * Cookie-authenticated requests that change things must come from our own origin (CSRF).
   */
  authenticate(req: FastifyRequest, opts: { adminOnly?: boolean } = {}): Actor {
    // Only a Bearer header is ours: a proxy's HTTP Basic auth must not hide the session cookie.
    const header = req.headers.authorization;
    if (header && /^Bearer\s/i.test(header)) {
      const m = /^Bearer (pk_api_[A-Za-z0-9_-]+)$/.exec(header);
      const token = m ? this.store.useApiToken(tokenHash(m[1]!)) : null;
      if (!token) throw new HttpError(401, 'unauthorized', 'invalid API token');
      if (opts.adminOnly) throw new HttpError(403, 'forbidden', 'requires an admin session');
      return { kind: 'api', name: token.name, tokenId: token.id };
    }
    if (this.hasSession(req)) {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !this.sameOrigin(req)) {
        throw new HttpError(403, 'forbidden', 'cross-origin request rejected');
      }
      return { kind: 'admin', name: 'admin', session: readCookie(req, SESSION_COOKIE)! };
    }
    throw new HttpError(401, 'unauthorized', 'missing credentials');
  }

  private sameOrigin(req: FastifyRequest): boolean {
    const origin = req.headers.origin;
    if (!origin) return false;
    const allowed = new Set([new URL(this.settings.publicUrl).origin]);
    if (req.headers.host) {
      allowed.add(`http://${req.headers.host}`);
      allowed.add(`https://${req.headers.host}`);
    }
    return allowed.has(origin);
  }
}

export function readCookie(req: FastifyRequest, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

export function sendError(reply: FastifyReply, err: HttpError): FastifyReply {
  return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
}
