import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Controller } from '../app.ts';

const STATIC_DIR = new URL('./static/', import.meta.url);
const TYPES: Record<string, string> = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
};
/** The admin UI's files, by their path under /ui/. Fonts and the mark are described in docs/design.md. */
export const UI_FILES = [
  'app.js',
  'app.css',
  'map.js',
  'map.json',
  'mark.svg',
  'mark-night.svg',
  'fonts/instrument-sans-400.woff2',
  'fonts/instrument-sans-500.woff2',
  'fonts/instrument-sans-600.woff2',
  'fonts/jetbrains-mono-400.woff2',
];
const assets: Record<string, { type: string; body: Buffer }> = Object.fromEntries(
  UI_FILES.map((path) => [
    path,
    { type: TYPES[path.split('.').pop()!]!, body: readFileSync(new URL(path, STATIC_DIR)) },
  ]),
);

const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(
  reply: FastifyReply,
  title: string,
  body: string,
  { status = 200, plain = '' }: { status?: number; plain?: '' | 'brand' | 'night' } = {},
): FastifyReply {
  return reply
    .code(status)
    .header('content-security-policy', CSP)
    .header('x-content-type-options', 'nosniff')
    .header('referrer-policy', 'same-origin')
    .header('cache-control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>${escapeHtml(title)}</title><link rel="icon" href="/ui/mark.svg" type="image/svg+xml">` +
        `<link rel="stylesheet" href="/ui/app.css"></head><body${plain ? ` class="plain ${plain}"` : ''}>${body}</body></html>`,
    );
}

const SHELL = `<header><a href="/" class="brand"><img src="/ui/mark-night.svg" alt=""><span>Panelkeeper</span></a><nav><a href="/">Panels</a><a href="/updates">Updates</a><a href="/settings">Settings</a></nav><form method="post" action="/logout"><button type="submit">Log out</button></form></header><main id="main"><p class="muted">Loading…</p></main><script type="module" src="/ui/app.js"></script>`;
const MARK = `<img src="/ui/mark.svg" alt="">`;

/** Admin UI: login, then a single-page app over /api/v1 (docs/03-controller.md §5). */
export function registerUi(app: FastifyInstance, c: Controller): void {
  const sendAsset = (path: string, reply: FastifyReply) => {
    const asset = assets[path];
    if (!asset)
      return reply.code(404).send({ error: { code: 'not_found', message: 'no such asset' } });
    return reply.type(asset.type).header('cache-control', 'no-cache').send(asset.body);
  };
  app.get('/ui/:file', (req: FastifyRequest<{ Params: { file: string } }>, reply) =>
    sendAsset(req.params.file, reply),
  );
  app.get('/ui/fonts/:file', (req: FastifyRequest<{ Params: { file: string } }>, reply) =>
    sendAsset(`fonts/${req.params.file}`, reply),
  );

  const shell = (req: FastifyRequest, reply: FastifyReply) =>
    c.auth.hasSession(req) ? page(reply, 'Panelkeeper', SHELL) : reply.redirect('/login', 303);
  app.get('/', shell);
  app.get('/devices/:id', shell);
  app.get('/enroll', shell);
  app.get('/updates', shell);
  app.get('/settings', shell);

  const loginForm = (message: string) =>
    `<form method="post" action="/login" class="card fields login"><h1>${MARK}Panelkeeper</h1>${message}` +
    (c.auth.loginEnabled
      ? `<label><span>Password</span><input type="password" name="password" autocomplete="current-password" autofocus required></label><div><button class="primary" type="submit">Log in</button></div>`
      : `<p>Login is disabled: set <code>PK_ADMIN_PASSWORD_HASH</code> (deploy/README.md).</p>`) +
    `</form>`;

  const loginErrors: Record<string, (seconds: number) => string> = {
    '1': () => 'Wrong password.',
    busy: () => 'Too many login attempts at once. Wait a minute and try again.',
    wait: (s) =>
      `Too many wrong passwords. Try again in ${s < 90 ? `${s} seconds` : `${Math.ceil(s / 60)} minutes`}.`,
  };
  type LoginQuery = { Querystring: { failed?: string; s?: string } };
  app.get('/login', (req: FastifyRequest<LoginQuery>, reply) => {
    if (c.auth.hasSession(req)) return reply.redirect('/', 303);
    const seconds = Math.max(1, Math.min(3600, Number(req.query.s) || 1));
    const error = loginErrors[req.query.failed ?? '']?.(seconds);
    return page(
      reply,
      'Log in · Panelkeeper',
      loginForm(error ? `<p class="error">${error}</p>` : ''),
      { plain: 'brand' },
    );
  });

  app.post('/login', async (req, reply) => {
    const body = req.body as { password?: unknown } | null;
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!password) return reply.redirect('/login?failed=1', 303);
    const result = await c.auth.login(req, password);
    if ('failed' in result) {
      if (result.failed === 'busy') return reply.redirect('/login?failed=busy', 303);
      if (result.failed === 'wait')
        return reply.redirect(`/login?failed=wait&s=${result.seconds}`, 303);
      c.store.audit({ actor: 'admin', action: 'login.failed', params: { ip: req.ip } });
      return reply.redirect('/login?failed=1', 303);
    }
    c.store.audit({ actor: 'admin', action: 'login', params: { ip: req.ip } });
    return reply.header('set-cookie', result.cookie).redirect('/', 303);
  });

  // Ending the session also closes the streams it opened (the sessions' onEnd, in app.ts).
  app.post('/logout', (req, reply) =>
    reply.header('set-cookie', c.auth.logout(req)).redirect('/login', 303),
  );

  // The default kiosk page for a freshly enrolled device.
  app.get('/welcome', (_req, reply) =>
    page(
      reply,
      'Panelkeeper',
      `<main class="login card"><h1>${MARK}Panel ready</h1><p>This tablet is enrolled. Choose what it shows from the Panelkeeper admin page or from Homey.</p></main>`,
      { plain: 'night' },
    ),
  );
}
