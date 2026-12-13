import { createServer, type Server } from 'node:http';

export const LOCAL_UI_PORT = 8471;

export interface LocalStatus {
  name: string;
  status: string;
  detail: string;
  ip: string | null;
  controllerUrl: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Why the page didn't load, in plain words for the panel's own screen (docs/design.md §7). The
 * technical message still goes to the controller in `kiosk.error`. The Android app has the same
 * list in agent-android/core/…/Words.kt.
 */
export function plainLoadError(message: string): string {
  const m = message.toUpperCase();
  const http = /HTTP (\d{3})/.exec(message)?.[1];
  if (m.includes('NAME_NOT_RESOLVED')) return "The page's address wasn't found.";
  if (m.includes('INTERNET_DISCONNECTED') || m.includes('NETWORK_CHANGED'))
    return 'The tablet has no network.';
  if (
    [
      'CONNECTION_REFUSED',
      'TIMED_OUT',
      'ADDRESS_UNREACHABLE',
      'CONNECTION_RESET',
      'CONNECTION_CLOSED',
    ].some((k) => m.includes(k))
  )
    return "The server didn't answer.";
  if (m.includes('CERT') || m.includes('SSL')) return "The page's certificate isn't trusted.";
  if (http) return `The server had a problem (HTTP ${http}).`;
  return 'Something went wrong while loading it.';
}

/** When the kiosk loads the page again by itself (`kiosk.reloadOnErrorS`; 0 is never). */
export const retryText = (seconds: number): string =>
  seconds > 0 ? `Trying again in ${seconds} s.` : "It won't try again by itself.";

/** The local error page's address, for the kiosk to show when the page doesn't load. */
export const errorPageUrl = (base: string, url: string, message: string, retryS: number) =>
  `${base.replace(/\/?$/, '/')}error?${new URLSearchParams({ url, why: message, retry: String(retryS) }).toString()}`;

/** The mark (assets/brand/mark.svg), lit or not. */
export function markSvg(lit = true): string {
  const pane = lit ? '#7FE7CF' : '#3A4E55';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">` +
    `<path fill="#1F4E5F" d="M10 8h28a7 7 0 0 1 7 7v18a7 7 0 0 1-7 7H10a7 7 0 0 1-7-7V15a7 7 0 0 1 7-7z"/>` +
    `<path class="pane" fill="${pane}" d="M11 13h26a3 3 0 0 1 3 3v16a3 3 0 0 1-3 3H11a3 3 0 0 1-3-3V16a3 3 0 0 1 3-3z"/>` +
    `<path class="pane" fill="#FFFFFF" fill-opacity="${lit ? '.45' : '.12'}" d="M25 13h7L20 35h-7z"/>` +
    `<path fill="${pane}" d="M24 9.1a1.4 1.4 0 1 0 0 2.8a1.4 1.4 0 1 0 0-2.8z"/></svg>`
  );
}

/** Night colours, the name across the room, at most one button (docs/design.md §6). */
const STYLE = `
  html,body{height:100%;margin:0;background:#0B181D;color:#E6EFEE;font-family:system-ui,sans-serif}
  main{height:100%;box-sizing:border-box;padding:6vmin;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:2.4vmin}
  svg{width:16vmin;height:16vmin;margin-bottom:1vmin}
  h1{font-size:9vmin;line-height:1;margin:0;font-weight:600;color:#fff}
  .st{font-size:4.4vmin}
  h1.er{font-size:6.5vmin;font-weight:600}
  .dt,.mn{font-size:3.4vmin;color:#8FA3A7;max-width:80vw}
  .mn{font-family:ui-monospace,monospace;font-size:3vmin;overflow-wrap:anywhere}
  button{margin-top:2vmin;min-height:max(64px,10vmin);padding:0 7vmin;border:0;border-radius:2vmin;background:#7FE7CF;color:#0B181D;font:600 4vmin system-ui,sans-serif}
  .pulse .pane{animation:pulse 2.4s ease-in-out infinite}
  @keyframes pulse{50%{opacity:.35}}
  @media (prefers-reduced-motion:reduce){.pulse .pane{animation:none}}`;

const html = (body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Panelkeeper</title><style>${STYLE}</style></head><body>${body}</body></html>`;

/** Still on its way (starting, connecting, waiting for the page), rather than stuck. */
const waiting = (s: LocalStatus) => /^(Starting|Connecting|Connected)/.test(s.status);

export function statusPage(s: LocalStatus): string {
  return html(`<main id="main" class="${waiting(s) ? 'pulse' : ''}">
<span id="mark">${markSvg(waiting(s))}</span>
<h1 id="name">${esc(s.name)}</h1>
<div id="status" class="st">${esc(s.status)}</div>
<div id="detail" class="dt">${esc(s.detail)}</div>
<div class="mn"><span id="ip">${esc(s.ip ?? 'no network')}</span> · ${esc(s.controllerUrl)}</div>
</main><script>
const lit = ${JSON.stringify(markSvg(true))}, unlit = ${JSON.stringify(markSvg(false))};
setInterval(async () => {
  try {
    const s = await (await fetch('/status')).json();
    for (const k of ['name', 'status', 'detail']) document.getElementById(k).textContent = s[k];
    document.getElementById('ip').textContent = s.ip || 'no network';
    const w = /^(Starting|Connecting|Connected)/.test(s.status);
    document.getElementById('main').className = w ? 'pulse' : '';
    document.getElementById('mark').innerHTML = w ? lit : unlit;
  } catch {}
}, 3000);
</script>`);
}

/** The page Chrome shows when the kiosk's page doesn't load; *Try now* asks the agent to load it again. */
export function errorPage(q: URLSearchParams): string {
  const url = q.get('url') ?? '';
  const retry = Number(q.get('retry') ?? 30);
  return html(`<main>
${markSvg(false)}
<h1 class="er">Can't load the page</h1>
<div class="dt">${esc(plainLoadError(q.get('why') ?? ''))} ${esc(retryText(Number.isFinite(retry) ? retry : 30))}</div>
<div class="mn">${esc(url.replace(/^[a-z]+:\/\//i, '').slice(0, 80))}</div>
<button type="button" onclick="window.pkRetry && window.pkRetry('')">Try now</button>
</main>`);
}

/**
 * The pages Chrome shows besides the configured one, on http://127.0.0.1:8471/, bound to localhost
 * only: the start page ("Connecting to the controller…", the panel's name and IP, until the
 * controller's config says what to show) and the error page (`/error`).
 */
export function startLocalUi(status: () => LocalStatus, port = LOCAL_UI_PORT): Promise<Server> {
  const server = createServer((req, res) => {
    // Only for pages opened as 127.0.0.1 or localhost: a web page elsewhere that points its own
    // name at 127.0.0.1 (DNS rebinding) mustn't read the status, with the panel's name and IP.
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== '127.0.0.1' && host !== 'localhost') {
      res.writeHead(421).end();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.pathname === '/status') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(status()));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(url.pathname === '/error' ? errorPage(url.searchParams) : statusPage(status()));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
