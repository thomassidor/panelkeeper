import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  checkPassword,
  createCheckQueue,
  createSignInLimit,
  createStoredSessions,
  type CheckQueue,
  type SignInLimit,
  type StoredSessions,
} from 'keeperkit/auth';
import { checkRequest } from 'keeperkit/http';
import { isArgon2, secretDigest, verifyArgon2 } from '../crypto.ts';
import { HttpError } from '../errors.ts';
import type { Settings } from '../settings.ts';
import type { Store } from '../store.ts';

export const SESSION_COOKIE = 'pk_session';
const SESSION_DAYS = 30;
/** Marks a browser that has logged in before, so strangers' wrong passwords don't hold it up. */
const KNOWN_COOKIE = 'pk_known';

/** Who is calling: the admin (browser session) or an API token. Recorded in the audit log. */
export type Actor =
  | { kind: 'admin'; name: 'admin'; session: string }
  | { kind: 'api'; name: string; tokenId: string };

export function actorName(a: Actor): string {
  return a.kind === 'admin' ? 'admin' : `api:${a.name}`;
}

/**
 * The Set-Cookie values of a login (the session, and the known browser); or a wrong password, too
 * many logins being checked at once (`busy`), or a client that must wait `seconds` after wrong ones.
 */
export type LoginResult =
  { cookies: string[] } | { failed: 'wrong' | 'busy' } | { failed: 'wait'; seconds: number };

/**
 * The admin's login and sessions, on keeperkit (Decisions 6 and 25). Sessions live in memory: a
 * controller restart logs the admin out, which is fine for a single-user tool and keeps session
 * secrets out of the database.
 */
export class Auth {
  private readonly store: Store;
  private readonly settings: Settings;
  private readonly sessions: StoredSessions;
  /** The limit on guessing, by client address and for the admin account (Decision 25). */
  private readonly signIns: SignInLimit;
  /** Password checks at once, waiting, and per client address (keeperkit's cap). */
  private readonly checks: CheckQueue;

  constructor(
    store: Store,
    settings: Settings,
    opts: { onEnd?: (sessionId: string) => void; now?: () => number } = {},
  ) {
    this.store = store;
    this.settings = settings;
    const secure = settings.publicUrl.startsWith('https:');
    this.sessions = createStoredSessions({
      cookieName: SESSION_COOKIE,
      days: SESSION_DAYS,
      sameSite: 'Strict',
      secure,
      onEnd: (s) => opts.onEnd?.(s.id),
      ...(opts.now ? { now: opts.now } : {}),
    });
    this.signIns = createSignInLimit({
      // From the salted hash: nothing more to store, and a new password forgets the known browsers.
      secret: secretDigest(`known browsers:${settings.adminPasswordHash}`),
      trustProxy: settings.trustProxy,
      cookieName: KNOWN_COOKIE,
      sameSite: 'Strict',
      secure,
      maxDelayMs: 30_000,
      ...(opts.now ? { now: opts.now } : {}),
    });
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
   * doubling up to 30 s; after 10 in 15 minutes, until they are over), and 20 wrong ones from
   * anywhere leave strangers one try every 30 s. A few checks run at once and a few more wait, at
   * most 2 from one address, so one address can't keep the admin out.
   */
  async login(req: FastifyRequest, password: string): Promise<LoginResult> {
    try {
      const { who, wait, cookies } = await this.signIns.run(req.raw, 'admin', (key) =>
        this.checks.run(() => this.checkPassword(password), key),
      );
      if (wait) return { failed: 'wait', seconds: Math.ceil(wait / 1000) };
      if (!who) return { failed: 'wrong' };
      return { cookies: [this.sessions.issue(req.raw, { subject: 'admin' }), ...cookies] };
    } catch (err) {
      if ((err as { code?: unknown }).code === 'busy') return { failed: 'busy' };
      throw err;
    }
  }

  private checkPassword(password: string): Promise<boolean> {
    const hash = this.settings.adminPasswordHash;
    if (!hash) return Promise.resolve(false);
    return isArgon2(hash) ? verifyArgon2(password, hash) : checkPassword(password, hash);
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
