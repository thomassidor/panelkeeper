import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  checkPassword,
  createCheckQueue,
  createLimiter,
  createStoredSessions,
  type CheckQueue,
  type Limiter,
  type StoredSessions,
} from 'keeperkit/auth';
import { checkRequest, limitKey } from 'keeperkit/http';
import { isArgon2, verifyArgon2 } from '../crypto.ts';
import { HttpError } from '../errors.ts';
import type { Settings } from '../settings.ts';
import type { Store } from '../store.ts';

export const SESSION_COOKIE = 'pk_session';
const SESSION_DAYS = 30;

/** Who is calling: the admin (browser session) or an API token. Recorded in the audit log. */
export type Actor =
  | { kind: 'admin'; name: 'admin'; session: string }
  | { kind: 'api'; name: string; tokenId: string };

export function actorName(a: Actor): string {
  return a.kind === 'admin' ? 'admin' : `api:${a.name}`;
}

/**
 * A new session's Set-Cookie value; or a wrong password, too many logins being checked at once
 * (`busy`), or a client that must wait `seconds` after wrong ones.
 */
export type LoginResult =
  { cookie: string } | { failed: 'wrong' | 'busy' } | { failed: 'wait'; seconds: number };

/**
 * The admin's login and sessions, on keeperkit (Decisions 6 and 25). Sessions live in memory: a
 * controller restart logs the admin out, which is fine for a single-user tool and keeps session
 * secrets out of the database.
 */
export class Auth {
  private readonly store: Store;
  private readonly settings: Settings;
  private readonly sessions: StoredSessions;
  private readonly limiter: Limiter;
  /** Password checks at once, waiting, and per client address (keeperkit's cap). */
  private readonly checks: CheckQueue;

  constructor(
    store: Store,
    settings: Settings,
    opts: { onEnd?: (sessionId: string) => void; now?: () => number } = {},
  ) {
    this.store = store;
    this.settings = settings;
    this.sessions = createStoredSessions({
      cookieName: SESSION_COOKIE,
      days: SESSION_DAYS,
      sameSite: 'Strict',
      secure: settings.publicUrl.startsWith('https:'),
      onEnd: (s) => opts.onEnd?.(s.id),
      ...(opts.now ? { now: opts.now } : {}),
    });
    this.limiter = createLimiter({ maxDelayMs: 30_000, ...(opts.now ? { now: opts.now } : {}) });
    this.checks = createCheckQueue();
  }

  get loginEnabled(): boolean {
    return this.settings.adminPasswordHash !== '';
  }

  /** Whether `PK_ADMIN_PASSWORD_HASH` is an argon2 hash an earlier release made. */
  get legacyHash(): boolean {
    return isArgon2(this.settings.adminPasswordHash);
  }

  /**
   * Checks the admin password. After each wrong one the client address must wait longer (1 s,
   * doubling up to 30 s; after 10 in 15 minutes, until they are over). A few checks run at once and
   * a few more wait, at most 2 from one address, so one address can't keep the admin out.
   */
  async login(req: FastifyRequest, password: string): Promise<LoginResult> {
    const key = this.clientKey(req);
    const wait = this.limiter.wait(key);
    if (wait) return { failed: 'wait', seconds: Math.ceil(wait / 1000) };
    let ok: boolean;
    try {
      ok = await this.checks.run(() => this.checkPassword(password), key);
    } catch (err) {
      if ((err as { code?: unknown }).code === 'busy') return { failed: 'busy' };
      throw err;
    }
    if (!ok) {
      this.limiter.fail(key);
      return { failed: 'wrong' };
    }
    this.limiter.ok(key);
    return { cookie: this.sessions.issue(req.raw, { subject: 'admin' }) };
  }

  private checkPassword(password: string): Promise<boolean> {
    const hash = this.settings.adminPasswordHash;
    if (!hash) return Promise.resolve(false);
    return isArgon2(hash) ? verifyArgon2(password, hash) : checkPassword(password, hash);
  }

  /** The key the login limits count by: the client address, an IPv6 one by its /64 (Decision 34). */
  clientKey(req: FastifyRequest): string {
    return limitKey(req.raw, { trustProxy: this.settings.trustProxy });
  }

  /** Ends this browser's session (and closes the streams it opened); the Set-Cookie that clears it. */
  logout(req: FastifyRequest): string {
    return this.sessions.clear(req.raw);
  }

  /** The admin session's id, or null. */
  sessionId(req: FastifyRequest): string | null {
    return this.sessions.read(req.raw)?.id ?? null;
  }

  hasSession(req: FastifyRequest): boolean {
    return this.sessionId(req) !== null;
  }

  /**
   * Resolves the caller from `Authorization: Bearer pk_api_…` or the admin session cookie.
   * Cookie-authenticated requests that change things must come from our own origin (CSRF).
   */
  authenticate(req: FastifyRequest, opts: { adminOnly?: boolean } = {}): Actor {
    // Only a Bearer header is ours: a proxy's HTTP Basic auth must not hide the session cookie.
    const header = req.headers.authorization;
    if (header && /^Bearer\s/i.test(header)) {
      const token = this.store.tokens.fromRequest(req.raw, { kind: 'api' });
      if (!token) throw new HttpError(401, 'unauthorized', 'invalid API token');
      if (opts.adminOnly) throw new HttpError(403, 'forbidden', 'requires an admin session');
      return { kind: 'api', name: token.name, tokenId: String(token.id) };
    }
    const session = this.sessionId(req);
    if (session) {
      if (!this.sameOrigin(req))
        throw new HttpError(403, 'forbidden', 'cross-origin request rejected');
      return { kind: 'admin', name: 'admin', session };
    }
    throw new HttpError(401, 'unauthorized', 'missing credentials');
  }

  /**
   * A change must carry the Origin of `PK_PUBLIC_URL`, or of the address the page was opened at
   * (keeperkit's `checkRequest`, which needs an Origin on every change).
   */
  private sameOrigin(req: FastifyRequest): boolean {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
    if (req.headers.origin === new URL(this.settings.publicUrl).origin) return true;
    return (
      checkRequest(req.raw, { requireOrigin: true, trustProxy: this.settings.trustProxy }) === null
    );
  }
}

export function sendError(reply: FastifyReply, err: HttpError): FastifyReply {
  return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
}
