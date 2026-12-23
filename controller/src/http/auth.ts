import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  checkPassword,
  createCheckQueue,
  createSignInLimit,
  createStoredSessions,
  hashPassword,
  makeCode,
  normalizeCode,
  parseHash,
  type CheckQueue,
  type SignInLimit,
  type StoredSessions,
} from 'keeperkit/auth';
import { checkRequest } from 'keeperkit/http';
import { digestMatches, isArgon2, secretDigest, verifyArgon2 } from '../crypto.ts';
import { HttpError } from '../errors.ts';
import type { Settings } from '../settings.ts';
import type { Store } from '../store.ts';

const SESSION_COOKIE = 'pk_session';
const SESSION_DAYS = 30;
/** Marks a browser that has logged in before, so strangers' wrong passwords don't hold it up. */
const KNOWN_COOKIE = 'pk_known';
/** The shortest admin password, here and in `hash-password`. */
export const MIN_PASSWORD_LENGTH = 10;

/** Whether `PK_ADMIN_PASSWORD_HASH` can be used: not the example's, or half a line. */
export const isPasswordHash = (hash: string) => isArgon2(hash) || parseHash(hash) !== null;

/** Who is calling: the admin (browser session) or an API token. Recorded in the audit log. */
export type Actor =
  { kind: 'admin'; session: string } | { kind: 'api'; name: string; tokenId: string };

export function actorName(a: Actor): string {
  return a.kind === 'admin' ? 'admin' : `api:${a.name}`;
}

/**
 * The Set-Cookie values of a login (the session, and the known browser); or a wrong password, too
 * many logins being checked at once (`busy`), or a client that must wait `seconds` after wrong ones.
 */
export type LoginResult =
  { cookies: string[] } | { failed: 'wrong' | 'busy' } | { failed: 'wait'; seconds: number };

/** As {@link LoginResult}; `done`: someone else has just chosen the password. */
export type SetupResult = LoginResult | { failed: 'short' | 'done' };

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
  private signIns: SignInLimit;
  /** Password checks at once, waiting, and per client address (keeperkit's cap). */
  private readonly checks: CheckQueue;
  private readonly now: (() => number) | undefined;
  /**
   * While there is no admin password: the one-time code that lets someone choose it, new at every
   * start and shown only in the log (Decision 40). So only who can read the log can claim a fresh
   * controller.
   */
  private firstCode: string | null = null;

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
    this.now = opts.now;
    if (!this.passwordHash) this.firstCode = makeCode();
    this.signIns = this.newSignInLimit();
    this.checks = createCheckQueue();
  }

  private newSignInLimit(): SignInLimit {
    return createSignInLimit({
      // From the salted hash: nothing more to store, and a new password forgets the known browsers.
      secret: secretDigest(`known browsers:${this.passwordHash || this.firstCode}`),
      trustProxy: this.settings.trustProxy,
      cookieName: KNOWN_COOKIE,
      sameSite: 'Strict',
      secure: this.settings.publicUrl.startsWith('https:'),
      maxDelayMs: 30_000,
      ...(this.now ? { now: this.now } : {}),
    });
  }

  /** The admin password's hash: the setting, if it is one, else the one chosen in the browser. */
  private get passwordHash(): string {
    if (this.passwordInSettings) return this.settings.adminPasswordHash;
    return this.store.adminPasswordHash ?? '';
  }

  /** Whether the password comes from `PK_ADMIN_PASSWORD_HASH`, so it can't be changed here. */
  get passwordInSettings(): boolean {
    return isPasswordHash(this.settings.adminPasswordHash);
  }

  /** The one-time code to choose the admin password with; null once there is one. */
  get setupCode(): string | null {
    return this.firstCode;
  }

  /** Chooses the first admin password with the code from the log, and logs in. */
  async setUp(req: FastifyRequest, code: string, password: string): Promise<SetupResult> {
    if (!this.firstCode) return { failed: 'done' };
    const right = secretDigest(normalizeCode(this.firstCode));
    const { who, wait } = await this.signIns.run(req.raw, null, () =>
      digestMatches(normalizeCode(code), right),
    );
    if (wait) return { failed: 'wait', seconds: Math.ceil(wait / 1000) };
    if (!who) return { failed: 'wrong' };
    if (password.length < MIN_PASSWORD_LENGTH) return { failed: 'short' };
    const hash = await hashPassword(password);
    // Hashing takes a while: only the first of two at once gets it.
    if (!this.firstCode) return { failed: 'done' };
    this.firstCode = null;
    return { cookies: this.usePassword(req, hash) };
  }

  /** Changes the password chosen in the browser. Every other session ends. */
  async changePassword(
    req: FastifyRequest,
    current: string,
    password: string,
  ): Promise<SetupResult> {
    const checked = await this.login(req, current);
    if ('failed' in checked) return checked;
    if (password.length < MIN_PASSWORD_LENGTH) return { failed: 'short' };
    return { cookies: this.usePassword(req, await hashPassword(password)) };
  }

  /** Saves a new password, ends the sessions of the old one and starts one here: its cookies. */
  private usePassword(req: FastifyRequest, hash: string): string[] {
    this.store.adminPasswordHash = hash;
    this.sessions.endAll('admin');
    this.signIns = this.newSignInLimit();
    return [
      this.sessions.issue(req.raw, { subject: 'admin' }),
      ...this.signIns.remember(req.raw, 'admin'),
    ];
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
    const hash = this.passwordHash;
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
      return { kind: 'admin', session };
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
