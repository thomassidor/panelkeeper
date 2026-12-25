// Panelkeeper admin UI. Plain browser JS, no build step. Talks to /api/v1 with the session cookie.
// Everything from devices (names, URLs, titles, logs) is untrusted: text is set with textContent only.

const main = document.getElementById('main');

/** Creates an element. `attrs` keys starting with "on" become listeners; children may be strings. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

/** Sets an element's text only if it differs, so what is drawn, and a click on it, stays. */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/**
 * Makes `nodes` the children of `parent`, in this order. Those already in place aren't touched: an
 * element that is taken out, if only for a moment, loses the keyboard focus.
 */
function arrange(parent, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...parent.children]) if (!wanted.has(child)) child.remove();
  nodes.forEach((node, i) => {
    const there = parent.children[i];
    if (there !== node) parent.insertBefore(node, there ?? null);
  });
}

/** How far to move a menu that spans left..right sideways so it stays `margin` inside the window. */
function menuShift(left, right, viewport, margin) {
  if (left < margin) return margin - left;
  if (right > viewport - margin) return Math.max(viewport - margin - right, margin - left);
  return 0;
}

// What went wrong, in words for people (docs/design.md §7): the API and the panels answer with a
// code and a message that says "device".
const ERROR_TEXT = {
  device_offline: 'The panel is offline.',
  timeout: 'The panel didn’t answer in time.',
  not_supported: 'This panel can’t do that.',
  internal: 'Something went wrong on the controller. Its log says what.',
};
function errorText({ code, message } = {}) {
  if (message === 'kiosk_not_foreground')
    return 'Something else is in front on the tablet, such as its settings.';
  if (ERROR_TEXT[code]) return ERROR_TEXT[code];
  // Not in the middle of an address or a path, such as /dev/video0 or https://device.example.
  const text = String(message ?? '')
    .replace(
      /(?<![\w/.-])(d)evice(s?)(?![\w/-]|\.\w)/gi,
      (_, d, s) => `${d === 'D' ? 'P' : 'p'}anel${s}`,
    )
    .trim();
  if (!text) return 'Something went wrong.';
  if (code === 'failed') return `That didn’t work: ${text}`;
  return `${text[0].toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;
}
// End of the error texts.

async function api(path, { method = 'GET', body, file } = {}) {
  const json = body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(`/api/v1${path}`, {
    method,
    // A setting saved as the page closes still arrives. Browsers allow 64 KiB of such requests.
    keepalive: method === 'PATCH' && json !== undefined && json.length < 16_000,
    headers: file
      ? { 'content-type': 'application/octet-stream' }
      : body === undefined
        ? {}
        : { 'content-type': 'application/json' },
    body: file ?? json,
  }).catch((err) => {
    throw new Error('Can’t reach the controller.', { cause: err });
  });
  if (res.status === 401) {
    location.href = '/login';
    throw new Error('logged out');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      data.error ? errorText(data.error) : `The controller didn’t answer (HTTP ${res.status}).`,
    );
  return data;
}

function toast(text, isError = false) {
  const t = h(
    'div',
    { class: `toast ${isError ? 'error' : ''}`, role: isError ? 'alert' : 'status' },
    text,
  );
  // Only what is inside the element that fills the display can be seen then (the large view).
  (document.fullscreenElement ?? document.body).append(t);
  setTimeout(() => t.remove(), isError ? 6000 : 2500);
}

/** A Copy button. `text` may be a function, for text that changes. */
function copyButton(text, attrs = {}) {
  const copy = () => navigator.clipboard.writeText(typeof text === 'function' ? text() : text);
  return h('button', { ...attrs, onclick: action(copy, 'Copied') }, 'Copy');
}

/** Time fields with a choice they haven't sent yet: each a function that sends it now. */
const unsent = new Set();
// Closing or reloading the page would lose it; a phone may close a page it no longer shows.
const sendUnsent = () => {
  for (const send of [...unsent]) send();
};
window.addEventListener('pagehide', sendUnsent);
document.addEventListener('visibilitychange', () => document.hidden && sendUnsent());

/**
 * A time of day, `value` as HH:MM, in an hour and a minute list: browsers write their own time
 * field in the clock of the device, whatever is set here. It sends `change` a moment after the
 * last choice, as a change may redraw the page and the second list would close, or at once if the
 * page is being left.
 */
function timeInput(value, label) {
  const two = (n) => String(n).padStart(2, '0');
  const list = (count, text, chosen, what) => {
    const options = Array.from({ length: count }, (_, n) =>
      h('option', { value: two(n) }, text(n)),
    );
    const select = h('select', { 'aria-label': `${label}, ${what}` }, ...options);
    select.value = chosen;
    return select;
  };
  const hour = list(24, fmtHour, value.slice(0, 2), 'hour');
  const minute = list(60, two, value.slice(3, 5), 'minute');
  const box = h('span', { class: 'time-input', role: 'group', 'aria-label': label }, hour, minute);
  Object.defineProperty(box, 'value', { get: () => `${hour.value}:${minute.value}` });
  let timer = null;
  const send = () => {
    clearTimeout(timer);
    unsent.delete(send);
    box.dispatchEvent(new Event('change'));
  };
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(send, 1000);
  };
  for (const select of [hour, minute]) {
    select.addEventListener('change', (ev) => {
      ev.stopPropagation();
      unsent.add(send);
      soon();
    });
    select.addEventListener('focus', () => clearTimeout(timer));
    select.addEventListener('blur', () => unsent.has(send) && soon());
  }
  return box;
}

/** Runs an async action from a button, disabling it meanwhile and reporting errors. */
function action(fn, okText) {
  return async (ev) => {
    const btn = ev?.currentTarget;
    if (btn) btn.disabled = true;
    try {
      await fn(ev);
      if (okText) toast(okText);
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  };
}

// How times are written: the 12- or 24-hour clock set under Settings, else as the browser does.
let clock = 'auto';
const clockOptions = () => (clock === 'auto' ? {} : { hourCycle: clock === '12h' ? 'h12' : 'h23' });
const twelveHours = () =>
  new Intl.DateTimeFormat([], { hour: 'numeric', ...clockOptions() }).resolvedOptions().hour12;
/** A time of day, such as 22:30 or 10:30 pm. */
const fmtClock = (date) =>
  date.toLocaleTimeString([], {
    hour: twelveHours() ? 'numeric' : '2-digit',
    minute: '2-digit',
    ...clockOptions(),
  });
/** The same from minutes since midnight. */
const fmtMinutes = (m) => fmtClock(new Date(2000, 0, 1, Math.floor(m / 60) % 24, m % 60));
/** An hour by itself: 22, or 10 pm. */
const fmtHour = (hour) =>
  twelveHours()
    ? `${hour % 12 || 12} ${hour % 24 < 12 ? 'am' : 'pm'}`
    : String(hour).padStart(2, '0');
// End of the clock.
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString([], clockOptions()) : '—');
/** Date and time without seconds, for table columns. */
const fmtShort = (iso) =>
  iso
    ? new Date(iso).toLocaleString([], {
        dateStyle: 'short',
        timeStyle: 'short',
        ...clockOptions(),
      })
    : '—';
const ago = (iso) => {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
/** A file size in MB, or kB below one MB. */
const fmtSize = (bytes) =>
  bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} kB`;
const pct = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const platformName = (p) => (p === 'android' ? 'Android' : p === 'linux' ? 'Linux' : p);

/** A table with headings that scrolls inside its card on a narrow screen. */
function table(headings, body) {
  return h(
    'div',
    { class: 'table-wrap' },
    h('table', {}, h('thead', {}, h('tr', {}, ...headings.map((t) => h('th', {}, t)))), body),
  );
}
/** The rows of a table body, or one row saying it is empty. */
const rowsOr = (rows, columns, text) =>
  rows.length ? rows : [h('tr', {}, h('td', { colspan: String(columns), class: 'empty' }, text))];

/** A battery meter: the level as a bar, warn below 25 %, danger below 15 %, and ⚡ while charging. */
function battery(b) {
  const level = b?.level;
  if (level === null || level === undefined) return h('span', { class: 'batt' }, 'Battery —');
  const bar = h('b');
  bar.style.width = `calc(${Math.max(0, Math.min(100, level))}% - 2px)`;
  return h(
    'span',
    {
      class: `batt ${level < 15 ? 'empty' : level < 25 ? 'low' : ''}`,
      title: `Battery ${level}%${b.charging ? ', charging' : ''}`,
    },
    h('i', {}, bar),
    `${level}%${b.charging ? ' ⚡' : ''}`,
  );
}

// --------------------------------------------------------------------------- live events

const listeners = new Set();
let source = null;
function onEvent(fn) {
  listeners.add(fn);
  if (!source) connectEvents();
  return () => listeners.delete(fn);
}
const tell = (type, data) => {
  for (const l of listeners) l(type, data);
};
function connectEvents() {
  source = new EventSource('/api/v1/events');
  for (const type of [
    'device.online',
    'device.offline',
    'device.removed',
    'device.state',
    'device.event',
    'device.config.applied',
    'deployment',
    'resync',
  ])
    source.addEventListener(type, (e) => tell(type, e.data ? JSON.parse(e.data) : {}));
  // The browser reconnects after a lost connection, but gives up at any answer but 200: a login
  // that ended with a restart of the controller, or a proxy's 502 meanwhile.
  source.addEventListener('error', (ev) => {
    if (ev.target.readyState === EventSource.CLOSED) setTimeout(reconnectEvents, 3000);
  });
}
async function reconnectEvents() {
  try {
    await api('/info'); // goes to the login page if that is what it takes
  } catch {
    setTimeout(reconnectEvents, 3000);
    return;
  }
  connectEvents();
  tell('resync', {}); // what happened meanwhile was missed
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

// --------------------------------------------------------------------------- devices list

const SETUP_HIDDEN = 'panelkeeper.setupHidden';
/** Whether a step after the address is still to do: with a panel on it, the address works. */
const setupListNeeded = (devices, tokens) =>
  !localStorage.getItem(SETUP_HIDDEN) &&
  !(
    devices.some((d) => d.state?.kiosk?.url && !/\/welcome$/.test(d.state.kiosk.url)) &&
    tokens.some((t) => !t.revokedAt)
  );

const REPO = 'https://github.com/thomassidor/panelkeeper/blob/main';
const docLink = (path, text) =>
  h('a', { href: `${REPO}/${path}`, target: '_blank', rel: 'noopener' }, text);

/**
 * Whether tablets will reach the controller, in words (docs/03-controller.md Decision 42): `ok`, and
 * `text` with what to do if not. `opened` is the origin this page was opened at.
 */
function addressWords({ result, detail, untrustedProxy }, publicUrl, opened) {
  const why = detail ? ` (${detail})` : '';
  if (result === 'ok' && untrustedProxy)
    return {
      ok: false,
      text: 'Tablets can reach it, but Panelkeeper sees the reverse proxy’s address instead of theirs. Add PK_TRUST_PROXY=true to its settings.',
    };
  if (result === 'ok') return { ok: true, text: `Tablets can reach Panelkeeper at ${publicUrl}.` };
  const text = {
    certificate: `Tablets won’t trust the certificate of ${publicUrl}${why}. They need one from a public authority, such as Let’s Encrypt.`,
    websocket: `${publicUrl} answers, but the reverse proxy doesn’t pass WebSockets on${why}. Tablets could be added, but would never come online.`,
    other: `Something else than Panelkeeper answers at ${publicUrl}${why}. Check where the reverse proxy sends that name.`,
    unreachable: `Panelkeeper can’t reach its own address ${publicUrl}${why}. Check that the name leads to the reverse proxy, also from where the controller runs.`,
  }[result];
  const elsewhere =
    opened === new URL(publicUrl).origin
      ? ''
      : ` You opened this page at ${opened}; the address tablets use is PK_PUBLIC_URL in the settings.`;
  return { ok: false, text: text + elsewhere };
}

/** Whether this browser gets a tablet's WebSocket through to the controller. */
function browserReaches(wsUrl) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    // The controller's answer to a tablet without credentials.
    ws.onclose = (ev) => resolve(ev.code === 4003);
  });
}

async function checkAddress(info) {
  const found = await api('/address-check');
  // A container may not know a name that the rest of the network does: then ask from here.
  const opened = location.origin;
  if (found.result === 'unreachable' && opened === new URL(info.publicUrl).origin)
    if (await browserReaches(info.wsUrl)) found.result = 'ok';
  return addressWords(found, info.publicUrl, opened);
}

/**
 * The steps from nothing to a panel showing a dashboard in Homey, each ticked off from what the
 * controller already knows. Shown on the Panels page until they are done or hidden. `address` is
 * what checkAddress found (null while it looks), and `recheck` looks again.
 */
function setupChecklist(devices, tokens, address, recheck, drawn) {
  const first = devices[0];
  const steps = [
    {
      done: address?.ok ?? false,
      title: 'Check the address',
      text: address?.text ?? 'Looking whether tablets can reach Panelkeeper…',
      problem: address?.ok === false,
    },
    {
      done: devices.length > 0,
      title: 'Add your first panel',
      text: 'An Android tablet, or an x86-64 one that becomes a Linux kiosk.',
      href: '/enroll',
      link: 'Add a panel',
    },
    {
      done: devices.some((d) => d.state?.kiosk?.url && !/\/welcome$/.test(d.state.kiosk.url)),
      title: 'Choose what it shows',
      text: 'Set its start page: a Homey dashboard, Home Assistant or any web page.',
      href: first ? `/devices/${encodeURIComponent(first.id)}#settings` : null,
      link: first ? `Open ${first.name}` : null,
    },
    {
      done: tokens.some((t) => !t.revokedAt),
      title: 'Connect Homey (optional)',
      text: 'Make a token for the Panelkeeper app on Homey.',
      href: '/settings',
      link: 'Go to Settings',
    },
  ];
  if (!setupListNeeded(devices, tokens)) return null;
  // Panels report every few seconds: keep the drawn list, and a click on it, unless a step changed.
  const key = JSON.stringify(steps.map((s) => [s.done, s.href, s.text]));
  if (drawn?.dataset.key === key) return drawn;
  const box = h(
    'section',
    { class: 'card stack setup', 'data-key': key },
    h(
      'div',
      { class: 'row' },
      h('h2', { class: 'grow', style: 'margin:0' }, 'Get started'),
      h(
        'button',
        {
          class: 'small',
          onclick: () => {
            localStorage.setItem(SETUP_HIDDEN, '1');
            box.remove();
          },
        },
        'Hide',
      ),
    ),
    h(
      'ol',
      { class: 'checklist' },
      ...steps.map((s) =>
        h(
          'li',
          { class: s.done ? 'done' : '' },
          h('span', { class: 'tick', 'aria-label': s.done ? 'Done' : 'To do' }, s.done ? '✓' : ''),
          h(
            'div',
            {},
            h('strong', {}, s.title),
            h(
              'div',
              { class: s.problem ? 'small error' : 'small muted' },
              s.text,
              !s.done && s.href ? [' ', h('a', { href: s.href }, `${s.link} →`)] : null,
              s.problem && [
                ' ',
                docLink('docs/getting-started.md#when-something-doesnt-work', 'How to fix it'),
                ' ',
                h('button', { class: 'small', onclick: recheck }, 'Check again'),
              ],
            ),
          ),
        ),
      ),
    ),
  );
  return box;
}

/** A panel's card on the Panels page. `update` changes only what differs from what it shows. */
function deviceCard(id) {
  let online = false;
  const img = h('img', { class: 'thumb', alt: '' });
  const seen = h('span', { class: 'seen' });
  const dot = h('span', { class: 'dot' });
  const name = h('strong');
  const platform = h('span', { class: 'chip' });
  let batt = h('span');
  const brightness = h('span', { title: 'Brightness' });
  const url = h('div', { class: 'url' });
  const model = h('span');
  const version = h('span', { class: 'mono' });
  const refreshThumb = () => {
    if (online)
      img.src = `/api/v1/devices/${encodeURIComponent(id)}/screen.jpg?maxWidth=480&t=${Date.now()}`;
  };
  const el = h(
    'a',
    { class: 'card device-card', href: `/devices/${encodeURIComponent(id)}` },
    h('div', { class: 'thumb-box' }, img, seen),
    h('div', { class: 'head' }, dot, name, platform),
    h('div', { class: 'meta' }, batt, brightness),
    url,
    h('div', { class: 'foot' }, model, version),
  );
  const update = (d) => {
    const s = d.state ?? {};
    online = d.online;
    img.dataset.online = String(online);
    if (!img.src) refreshThumb();
    seen.hidden = online;
    setText(seen, online ? '' : `Offline · seen ${ago(d.lastSeenAt)}`);
    dot.className = `dot ${online ? 'on' : ''}`;
    dot.title = online ? 'Online' : 'Offline';
    setText(name, d.name);
    setText(platform, platformName(d.platform));
    const meter = battery(s.battery);
    if (meter.outerHTML !== batt.outerHTML) {
      batt.replaceWith(meter);
      batt = meter;
    }
    setText(brightness, `☀ ${pct(s.screen?.brightness)}${s.screen?.on === false ? ' (off)' : ''}`);
    url.title = s.kiosk?.url ?? '';
    setText(url, s.kiosk?.url ?? '');
    setText(model, d.model ?? '');
    setText(version, d.agentVersion ?? '');
  };
  return { el, update, refreshThumb };
}

async function devicesPage({ main, onLeave }) {
  document.title = 'Panels · Panelkeeper';
  const grid = h('div', { class: 'grid' });
  const summary = h('span', { class: 'muted small' });
  const setup = h('div');
  main.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('h1', {}, 'Panels', summary),
      h('a', { class: 'button primary', href: '/enroll' }, 'Add a panel'),
    ),
    setup,
    grid,
  );
  const cards = new Map();
  // What the checklist needs besides the panels; it changes on other pages, so once is enough.
  const [info, { tokens }] = await Promise.all([api('/info'), api('/api-tokens')]);

  let address = null;
  const recheck = async () => {
    address = null;
    await render();
    address = await checkAddress(info).catch((err) => ({ ok: false, text: err.message }));
    await render();
  };
  const render = async () => {
    const { devices } = await api('/devices');
    const list = setupChecklist(devices, tokens, address, recheck, setup.firstElementChild);
    if (list !== setup.firstElementChild) setup.replaceChildren(list ?? '');
    const online = devices.filter((d) => d.online).length;
    summary.textContent = devices.length
      ? `${devices.length} ${devices.length === 1 ? 'panel' : 'panels'} · ${online} online`
      : '';
    for (const id of cards.keys()) if (!devices.some((d) => d.id === id)) cards.delete(id);
    if (devices.length === 0) {
      grid.replaceChildren(
        h(
          'p',
          { class: 'muted' },
          'No panels yet. ',
          h('a', { href: '/enroll' }, 'Add your first panel'),
          '.',
        ),
      );
      return;
    }
    // Panels report every few seconds: their cards stay, and with them the keyboard focus.
    for (const d of devices) {
      if (!cards.has(d.id)) cards.set(d.id, deviceCard(d.id));
      cards.get(d.id).update(d);
    }
    arrange(
      grid,
      devices.map((d) => cards.get(d.id).el),
    );
  };

  await render();
  if (setup.firstElementChild) void recheck().catch(() => {});
  const timer = setInterval(() => {
    if (document.visibilityState === 'visible') for (const c of cards.values()) c.refreshThumb();
  }, 10_000);
  onLeave(() => clearInterval(timer));
  const refresh = debounce(() => render().catch(() => {}), 300);
  onLeave(onEvent((type) => type !== 'device.event' && refresh()));
}

// --------------------------------------------------------------------------- device detail

/** A camera's name, numbered if another has the same. Linux calls one "Name: Nam", cut short. */
function cameraName(cameras, i) {
  const names = cameras.map((c) => c.label.split(':')[0].trim() || c.id);
  const same = names.filter((n) => n === names[i]).length > 1;
  return same ? `${names[i]} ${i + 1}` : names[i];
}
const capitalize = (s) => s[0].toUpperCase() + s.slice(1);

const ROTATIONS = [
  ['normal', 'Normal'],
  ['90', '90° clockwise'],
  ['180', 'Upside down'],
  ['270', '90° counter-clockwise'],
];
/** Seconds the way people say them. */
const fmtDuration = (s) =>
  s % 3600 === 0 && s >= 3600
    ? `${s / 3600} h`
    : s % 60 === 0 && s >= 60
      ? `${s / 60} min`
      : `${s} s`;
const fmtUptime = (s) =>
  s < 3600
    ? `${Math.round(s / 60)} min`
    : s < 172800
      ? `${Math.round(s / 3600)} h`
      : `${Math.round(s / 86400)} days`;
const fmtMb = (mb) => (mb >= 2048 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
const locationText = (l) => (l ? `${l.latitude}, ${l.longitude}` : '');
/** The newest update uploaded for a platform, if there is one. */
const newestFor = (artifacts, platform) =>
  artifacts
    .filter((a) => a.platform === platform)
    .sort((x, y) => Date.parse(y.uploadedAt) - Date.parse(x.uploadedAt))[0];
/** Wi-Fi signal in words, from its strength in dBm. */
const signal = (dbm) =>
  dbm == null
    ? ''
    : dbm >= -60
      ? 'strong'
      : dbm >= -70
        ? 'good'
        : dbm >= -80
          ? 'weak'
          : 'very weak';

/** Config fields by what people call them, for the history. */
const FIELD_NAMES = {
  name: 'name',
  timezone: 'time zone',
  'kiosk.url': 'start page',
  'kiosk.zoom': 'zoom',
  'kiosk.reloadOnErrorS': 'page retry',
  'kiosk.userAgentSuffix': 'user-agent suffix',
  'display.brightness': 'brightness',
  'display.screenTimeoutS': 'screen timeout',
  'display.schedule': 'brightness schedule',
  'display.sun.follow': 'following the sun',
  'display.sun.darkBrightness': 'brightness after dark',
  'display.light.follow': 'adjusting to the light in the room',
  'display.light.darkLux': 'the room with the lights off',
  'display.light.brightLux': 'the room with the lights on',
  location: 'location',
  'display.wakeOnTouch': 'wake on touch',
  'display.offMode': 'screen off mode',
  'video.encoder': 'video encoding',
  'detection.cameraId': 'person detection camera',
  'detection.where': 'where detection runs',
  'detection.wakeScreen': 'wake when someone comes',
  'updates.osWindow': 'system update window',
  'android.hiddenPackages': 'hidden apps',
  'android.statusBar': 'status bar',
  'android.maintenancePin': 'maintenance PIN',
  'android.rotation': 'rotation',
  'linux.rotation': 'rotation',
  'linux.chargeLimit': 'charge limit',
  'linux.execAllowed': 'remote commands',
  'linux.execAsRoot': 'remote commands as root',
  telemetryIntervalS: 'status interval',
};
/** The fields a merge patch touches, by name: arrays and the known fields count as one. */
function patchFields(patch, prefix = '') {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return [prefix];
  return Object.entries(patch).flatMap(([k, v]) => {
    const path = prefix ? `${prefix}.${k}` : k;
    if (FIELD_NAMES[path]) return [path];
    if (path.startsWith('cameras.')) return ['camera rotation'];
    return patchFields(v, path);
  });
}
const fieldNames = (patch) => [...new Set(patchFields(patch).map((p) => FIELD_NAMES[p] ?? p))];

const DEPLOY_STATUS = {
  pending: 'waiting for the panel',
  sent: 'installing',
  done: 'installed',
  failed: 'failed',
  cancelled: 'cancelled',
  cancel: 'cancelled', // by someone, in the audit log
};

/** A line of the panel's history (the audit log) in words. */
function describeAudit(e) {
  const p = e.params ?? {};
  const cmd = e.action.startsWith('cmd:') ? e.action.slice(4) : null;
  const commands = {
    'display.setBrightness': () => `Brightness ${p.value}%${p.persist ? ' (saved)' : ''}`,
    'display.setPower': () => (p.on ? 'Turned the screen on' : 'Turned the screen off'),
    'kiosk.loadUrl': () => `Opened ${p.url}${p.persist ? ' (saved as start page)' : ''}`,
    'kiosk.reload': () => 'Reloaded the page',
    'kiosk.clearCache': () => 'Cleared the browser cache',
    'kiosk.maintenance': () => `Maintenance mode for ${p.minutes} min`,
    'device.reboot': () => 'Rebooted',
    'agent.update': () => `Sent update ${p.version}`,
    'agent.restart': () => 'Restarted the agent',
    'logs.tail': () => 'Fetched the log',
    'screen.stream.start': () => 'Watched the screen',
    'camera.stream.start': () => 'Watched a camera',
    'screen.capture': () => 'Took a screenshot',
    'camera.snapshot': () => 'Took a camera picture',
    'input.touch': () => 'Touched the screen',
    'input.key': () => (p.text ? `Typed ${p.text}` : `Pressed ${p.key}`),
    'system.exec': () => `Ran ${Array.isArray(p.cmd) ? p.cmd.join(' ') : 'a command'}`,
  };
  let what;
  if (cmd) what = commands[cmd]?.() ?? cmd;
  else if (e.action === 'device.enroll') what = `Added as “${p.label}”`;
  else if (e.action === 'device.rename') what = `Renamed to “${p.name}”`;
  else if (e.action === 'device.revoke') what = 'Removed';
  else if (e.action === 'config.patch') what = `Changed ${fieldNames(p).join(', ')}`;
  else if (e.action === 'deployment.create') what = `Update ${p.version ?? ''} queued`;
  else if (e.action.startsWith('deployment.'))
    what = `Update ${p.version ?? ''} ${DEPLOY_STATUS[e.action.slice(11)] ?? e.action.slice(11)}${p.error ? `: ${p.error}` : ''}`;
  else what = e.action;
  const failed = e.result?.ok === false;
  return failed ? `${what}: failed (${e.result.error?.code ?? 'error'})` : what;
}
const actorLabel = (a) =>
  a === 'admin'
    ? 'Admin'
    : a.startsWith('api:')
      ? `Token “${a.slice(4)}”`
      : ({
          enrollment: 'Setup',
          controller: 'Controller',
          detection: 'Person detection',
          tool: 'Tablet tool',
        }[a] ?? a);

/** A live event in words, and whether it is a routine status report (hidden unless asked for). */
function describeEvent(type, data) {
  if (type === 'device.online') return { text: 'Came online' };
  if (type === 'device.offline') return { text: 'Went offline' };
  if (type === 'device.config.applied')
    return {
      text: data.ok
        ? `Applied settings v${data.configVersion}`
        : `Refused settings v${data.configVersion}`,
    };
  if (type === 'deployment')
    return {
      text: `Update ${data.version} ${DEPLOY_STATUS[data.status] ?? data.status}${data.error ? `: ${data.error}` : ''}`,
    };
  if (type === 'device.state') {
    // A state patch as "screen.brightness 55, configVersion 3".
    const pairs = [];
    const walk = (v, path) => {
      if (v && typeof v === 'object' && !Array.isArray(v))
        for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
      else pairs.push(`${path} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    };
    walk(data.patch ?? {}, '');
    return { text: `Status: ${pairs.join(', ')}`, routine: true };
  }
  const x = data.data ?? {};
  switch (data.event) {
    case 'touch':
      return { text: 'Someone touched the screen', routine: true };
    case 'kiosk.loaded':
      return { text: `Page loaded: ${x.title || x.url || ''}` };
    case 'kiosk.error':
      return { text: `Page failed to load: ${x.message ?? ''}` };
    case 'person':
      return {
        text: x.present ? 'Someone came in front of the camera' : 'Nobody in front of the camera',
      };
    case 'agent.updating':
      return { text: `Installing update ${x.version}` };
    case 'agent.updateFailed':
      return { text: `Update ${x.version} failed: ${x.error}` };
    case 'agent.log':
      return { text: `Log (${x.level}): ${x.message}`, routine: x.level === 'debug' };
    default:
      return {
        text: `${data.event} ${Object.keys(x).length ? JSON.stringify(x) : ''}`,
      };
  }
}

const TABS = [
  ['overview', 'Overview'],
  ['settings', 'Settings'],
  ['activity', 'Activity'],
];

/** A small stroke icon; `paths` is fixed markup from this file, never from a device. */
function icon(paths) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('class', 'icon');
  s.innerHTML = paths;
  return s;
}
const ICON_EDIT = '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>';
const ICON_DOWN = '<path d="m6 9 6 6 6-6"/>';
const ICON_EXPAND = '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>';
const ICON_TOUCH =
  '<path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V10"/><path d="M12 9.5a1.5 1.5 0 0 1 3 0V11"/><path d="M15 10.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-2.7L3.6 15a1.5 1.5 0 0 1 2.4-1.8L9 16"/>';

/** When something happened, as a list of recent things says it: the time today, else the day. */
function fmtWhen(iso) {
  const t = new Date(iso);
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(new Date()) - day(t)) / 86_400_000);
  const time = fmtClock(t);
  if (days === 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  return t.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

// The brightness schedule as the agents work it out (packages/protocol/src/schedule.ts).
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
function localMinutes(timeZone) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date());
  } catch {
    return localMinutes('UTC');
  }
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}
function inWindow(m, from, to) {
  const a = toMinutes(from);
  const b = toMinutes(to);
  if (a === b) return false;
  return a < b ? m >= a && m < b : m >= a || m < b;
}
/** The sun's height in degrees at a time in ms, negative below the horizon. */
function sunElevation(ms, latitude, longitude) {
  const at = new Date(ms);
  const rad = Math.PI / 180;
  const minutes = at.getUTCHours() * 60 + at.getUTCMinutes() + at.getUTCSeconds() / 60;
  const day = (ms - Date.UTC(at.getUTCFullYear(), 0, 1)) / 86_400_000;
  const g = ((2 * Math.PI) / 365) * (day - 0.5);
  const equationOfTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(g) -
      0.032077 * Math.sin(g) -
      0.014615 * Math.cos(2 * g) -
      0.040849 * Math.sin(2 * g));
  const declination =
    0.006918 -
    0.399912 * Math.cos(g) +
    0.070257 * Math.sin(g) -
    0.006758 * Math.cos(2 * g) +
    0.000907 * Math.sin(2 * g) -
    0.002697 * Math.cos(3 * g) +
    0.00148 * Math.sin(3 * g);
  const hourAngle = (minutes + equationOfTime + 4 * longitude) / 4 - 180;
  const sine =
    Math.sin(latitude * rad) * Math.sin(declination) +
    Math.cos(latitude * rad) * Math.cos(declination) * Math.cos(hourAngle * rad);
  return Math.asin(Math.max(-1, Math.min(1, sine))) / rad;
}
/**
 * The brightness a config asks for around now, by minute of the panel's day (below 0 or past 1440
 * for the days beside it): `at(m)` in percent, `trend(m)` -1, 0 or 1 as it fades down, stays or
 * fades up. Agents without the capability `display.sun` change at once and don't know the sun.
 */
function brightnessDay(config, now, nowMs, fades) {
  const { display, location } = config;
  const span = fades ? 15 : 1;
  const sun = fades && display.sun?.follow && location ? display.sun : null;
  const known = new Map();
  const asked = (m) => {
    if (known.has(m)) return known.get(m);
    const ofDay = ((m % 1440) + 1440) % 1440;
    let value = display.schedule.find((e) => inWindow(ofDay, e.from, e.to))?.brightness;
    if (value === undefined) {
      value = display.brightness;
      if (sun) {
        const height = sunElevation(
          nowMs + (m - now) * 60_000,
          location.latitude,
          location.longitude,
        );
        const light = Math.max(0, Math.min(1, (height + 6) / 12));
        value = sun.darkBrightness + (display.brightness - sun.darkBrightness) * light;
      }
    }
    known.set(m, value);
    return value;
  };
  return {
    fades,
    at: (m) => {
      let sum = 0;
      for (let i = 0; i < span; i++) sum += asked(m - i);
      return Math.round(sum / span);
    },
    trend: (m) => {
      const change = asked(m) - asked(m - span);
      return Math.abs(change) < 1e-6 ? 0 : Math.sign(change);
    },
  };
}
/** The fade `day` is in at minute `now`, or the next one within a day: { under, from, to, value }. */
function nextFade(day, now) {
  const under = day.trend(now) !== 0;
  let from = now;
  while (!under && day.trend(from) === 0) if (++from > now + 1440) return null;
  const trend = day.trend(from);
  let to = from;
  while (day.trend(to) === trend) if (++to > from + 1440) return null;
  return { under, from, to, value: day.at(to) };
}
/**
 * What the light in the room adds to the brightness, in points; null if it has no say. The agent
 * averages its readings, so it may be a little behind.
 */
function roomShift(config, lux) {
  const { light, sun } = config.display;
  if (!light?.follow || !sun?.follow || !config.location || lux == null) return null;
  if (light.darkLux === null || light.brightLux === null) return null;
  const dark = Math.log1p(light.darkLux);
  const bright = Math.log1p(light.brightLux);
  if (bright <= dark) return null;
  const t = Math.max(0, Math.min(1, (Math.log1p(Math.max(0, lux)) - dark) / (bright - dark)));
  return (2 * t - 1) * 20;
}
/** The planned brightness `plan` at minute `now`, with the room's `shift`. */
function roomBrightness(config, plan, now, shift) {
  const { display } = config;
  if (shift === null || display.schedule.some((e) => inWindow(now, e.from, e.to))) return plan;
  const levels = [display.brightness, display.sun.darkBrightness, plan];
  return Math.round(Math.max(Math.min(...levels), Math.min(Math.max(...levels), plan + shift)));
}
// End of the brightness schedule.

const usesSchedule = (config) =>
  config.display.schedule.length > 0 || Boolean(config.display.sun?.follow && config.location);

/**
 * Today's brightness as a bar, as bright as the panel will be, with `now` marked (minutes since
 * midnight, or null for no marker), and the hours under it.
 */
function scheduleBar(day, now) {
  const bar = h('div', { class: 'sched-bar', role: 'img' });
  const colour = (value) =>
    `color-mix(in srgb, var(--glow) ${Math.round(12 + (value / 100) * 50)}%, var(--bg))`;
  const stops = [];
  const steady = []; // { from, to, value }
  for (let m = 0; m < 1440; m += 5) {
    const value = day.at(m);
    if (stops.at(-1)?.value !== value || day.at(m + 5) !== value) stops.push({ m, value });
    if (steady.at(-1)?.value === value) steady.at(-1).to = m + 5;
    else steady.push({ from: m, to: m + 5, value });
  }
  const left = (m) => `${((m / 1440) * 100).toFixed(2)}%`;
  bar.style.background = `linear-gradient(90deg, ${stops.map((s) => `${colour(s.value)} ${left(s.m)}`).join(', ')}, ${colour(day.at(1439))} 100%)`;
  const long = steady.filter((p) => p.to - p.from > 140);
  bar.setAttribute(
    'aria-label',
    `Brightness through the day: ${long.map((p) => `${p.value}% from ${fmtMinutes(p.from)} to ${fmtMinutes(p.to)}`).join(', ')}`,
  );
  for (const p of long) {
    const label = h('span', {}, `${p.value}%`);
    label.style.left = left((p.from + p.to) / 2);
    bar.append(label);
  }
  if (now != null) {
    const marker = h('i', { title: `Now, ${fmtMinutes(now)}` });
    marker.style.left = left(now);
    bar.append(marker);
  }
  const axis = h(
    'div',
    { class: 'sched-axis small muted' },
    ...[0, 6, 12, 18, 24].map((t) => h('span', {}, fmtHour(t))),
  );
  return [bar, axis];
}

/** Commands the admin runs to look at a panel: not worth a line among its recent events. */
const LOOKING = new Set([
  'cmd:screen.stream.start',
  'cmd:camera.stream.start',
  'cmd:screen.capture',
  'cmd:camera.snapshot',
  'cmd:input.touch',
  'cmd:input.key',
  'cmd:logs.tail',
]);
/** How a recent event is marked: error, warn, ok or muted. */
function eventTone(type, data) {
  if (type === 'device.offline') return 'warn';
  if (type === 'device.online') return 'ok';
  if (type === 'device.config.applied') return data.ok ? 'ok' : 'error';
  if (type === 'deployment')
    return data.status === 'failed' ? 'error' : data.status === 'done' ? 'ok' : 'muted';
  const x = data.data ?? {};
  if (data.event === 'kiosk.error' || data.event === 'agent.updateFailed') return 'error';
  if (data.event === 'agent.log') return x.level === 'error' ? 'error' : 'warn';
  if (data.event === 'kiosk.loaded') return 'ok';
  return 'muted';
}

async function devicePage(id, { main, onLeave, setTitle }) {
  let [d, info] = await Promise.all([api(`/devices/${encodeURIComponent(id)}`), api('/info')]);
  setTitle(d.name);
  const enc = encodeURIComponent(id);
  // A command, and its result. Remote touches and keys pass { audit: false }: they aren't in
  // the recent history, so it needn't be reloaded.
  const cmd = (name, params = {}, { audit = true } = {}) =>
    api(`/devices/${enc}/commands`, { method: 'POST', body: { name, params } }).then((r) => {
      if (audit) reloadAudit();
      if (!r.ok) throw new Error(errorText(r.error));
      return r.data;
    });
  const has = (cap) => d.capabilities.includes(cap);
  let configErrors = null; // the settings the panel refused, from the last loadConfig
  let artifacts = []; // uploaded updates, to tell whether this panel runs the newest

  // ------------------------------------------------------------------ header
  const dot = h('span', { class: 'dot' });
  const title = h('span', {}, d.name);
  const nameBox = h('span', { class: 'name-box' });
  const showName = () =>
    nameBox.replaceChildren(
      title,
      h(
        'button',
        {
          class: 'icon-button',
          onclick: editName,
          title: 'Rename',
          'aria-label': 'Rename this panel',
        },
        icon(ICON_EDIT),
      ),
    );
  function editName() {
    const input = h('input', {
      value: d.name,
      maxlength: 64,
      required: true,
      'aria-label': 'Panel name',
    });
    input.addEventListener('keydown', (ev) => ev.key === 'Escape' && showName());
    nameBox.replaceChildren(
      h(
        'form',
        {
          class: 'row rename',
          onsubmit: action(async (ev) => {
            ev.preventDefault();
            const name = input.value.trim();
            if (name && name !== d.name) {
              d = { ...d, ...(await api(`/devices/${enc}`, { method: 'PATCH', body: { name } })) };
              title.textContent = d.name;
              setTitle(d.name);
              toast('Renamed');
            }
            showName();
          }),
        },
        input,
        h('button', { class: 'small primary', type: 'submit' }, 'Save'),
        h('button', { class: 'small', type: 'button', onclick: showName }, 'Cancel'),
      ),
    );
    input.focus();
    input.select();
  }
  showName();
  // One line that says whether the panel is all right, then what it is.
  const verdict = h('strong', { class: 'verdict' });
  const subline = h('span', { class: 'muted' });
  const statusLine = h('div', { class: 'status-line' }, verdict, subline);
  const notices = h('div', { class: 'banners' });

  const reloadBtn = h(
    'button',
    { onclick: action(() => cmd('kiosk.reload'), 'Page reloaded') },
    'Reload page',
  );
  // More: actions that are rare, or that interrupt the panel.
  const menuList = h('div', { class: 'menu-list', role: 'menu', hidden: true });
  const moreBtn = h(
    'button',
    {
      class: 'more',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      onclick: () => setMenu(menuList.hidden),
    },
    'More',
    icon(ICON_DOWN),
  );
  const menuBox = h('div', { class: 'menu' }, moreBtn, menuList);
  function setMenu(open) {
    menuList.hidden = !open;
    moreBtn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    // It hangs left from the button's right edge; on a phone that can be off the screen.
    menuList.style.translate = '';
    const r = menuList.getBoundingClientRect();
    const shift = menuShift(r.left, r.right, document.documentElement.clientWidth, 16);
    if (shift) menuList.style.translate = `${shift}px 0`;
    menuList.querySelector('button:not(:disabled)')?.focus();
  }
  menuBox.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !menuList.hidden) {
      setMenu(false);
      moreBtn.focus();
    }
  });
  const onDocClick = (ev) => !menuBox.contains(ev.target) && setMenu(false);
  document.addEventListener('click', onDocClick);
  const menuItem = (text, hint, fn, danger) =>
    h(
      'button',
      {
        class: `menu-item ${danger ? 'danger' : ''}`,
        role: 'menuitem',
        onclick: (ev) => {
          setMenu(false);
          return fn(ev);
        },
      },
      h('span', {}, text),
      hint && h('span', { class: 'small muted' }, hint),
    );
  const menuItems = [
    has('kiosk.maintenance') &&
      menuItem(
        'Maintenance mode for 10 min',
        'Someone at the tablet can use its own settings',
        action(() => cmd('kiosk.maintenance', { minutes: 10 }), 'Maintenance mode for 10 minutes'),
      ),
    has('kiosk') &&
      menuItem(
        'Clear the browser cache',
        null,
        action(() => cmd('kiosk.clearCache'), 'Cache cleared'),
      ),
    menuItem(
      'Restart the Panelkeeper app',
      'The page goes blank for a few seconds',
      action(() => cmd('agent.restart'), 'Restarting the app'),
    ),
    has('device.reboot') && h('hr'),
    has('device.reboot') &&
      menuItem(
        'Reboot the tablet…',
        'Back in about a minute',
        action(async () => {
          if (!confirm(`Reboot ${d.name}? It will be back in about a minute.`)) return;
          await cmd('device.reboot');
          toast('Rebooting');
        }),
        true,
      ),
  ].filter(Boolean);
  menuList.replaceChildren(...menuItems);

  const header = h(
    'div',
    { class: 'page-head device-head' },
    h('div', { class: 'grow' }, h('h1', {}, dot, nameBox), statusLine),
    h('div', { class: 'row' }, reloadBtn, menuBox),
  );

  // ------------------------------------------------------------------ tabs
  // #live was the first tab's name before it became Overview: old links still land there.
  const tabFromHash = () =>
    location.hash === '#live'
      ? 'overview'
      : TABS.some(([t]) => `#${t}` === location.hash)
        ? location.hash.slice(1)
        : 'overview';
  let tab = tabFromHash();
  const tabLinks = TABS.map(([t, text]) =>
    h('a', { href: `#${t}`, role: 'tab', 'data-tab': t }, text),
  );
  const tabBar = h('nav', { class: 'tabs', role: 'tablist' }, ...tabLinks);
  const panes = {};
  function showTab(t) {
    tab = t;
    for (const a of tabLinks) {
      const on = a.dataset.tab === t;
      a.classList.toggle('active', on);
      a.setAttribute('aria-selected', String(on));
    }
    for (const [name, pane] of Object.entries(panes)) pane.hidden = name !== t;
    syncMedia();
    if (t === 'activity') loadAudit().catch(() => {});
  }
  const onHash = () => showTab(tabFromHash());
  window.addEventListener('hashchange', onHash);

  // ------------------------------------------------------------------ overview: the picture
  // One frame shows the screen or one camera, chosen above it. Each picture keeps its shape
  // before its first frame arrives, so the page below it doesn't jump: the screen from the size
  // the device reported, a camera at 4:3, and each takes its real shape from that first frame.
  const shape = (img, w, h) => {
    if (w > 0 && h > 0) img.style.aspectRatio = `${w} / ${h}`;
  };
  const shapeFromFrame = (img) =>
    img.addEventListener('load', () => shape(img, img.naturalWidth, img.naturalHeight));
  const screen = h('img', { class: 'screen', alt: 'Screen' });
  shape(screen, d.display?.width ?? 16, d.display?.height ?? 10);
  shapeFromFrame(screen);
  const cameras = (has('camera') ? d.cameras : []).map((c, i, all) => {
    const name = all.length > 1 ? cameraName(all, i) : 'camera';
    const cam = {
      id: c.id,
      name,
      img: h('img', { class: 'screen', alt: name, title: name, hidden: true }),
    };
    shape(cam.img, 4, 3);
    shapeFromFrame(cam.img);
    return cam;
  });
  let shown = 'screen'; // 'screen' or a camera id
  const sources = [
    { id: 'screen', name: 'Screen' },
    ...cameras.map((c) => ({ id: c.id, name: capitalize(c.name) })),
  ].map((s) => ({
    ...s,
    btn: h(
      'button',
      {
        class: 'seg',
        type: 'button',
        onclick: () => {
          shown = s.id;
          syncMedia();
        },
      },
      s.name,
    ),
  }));
  const sourceSwitch =
    sources.length > 1
      ? h(
          'div',
          { class: 'segmented', role: 'group', 'aria-label': 'Show' },
          ...sources.map((s) => s.btn),
        )
      : h('strong', {}, 'Screen');
  const liveLabel = h('span', { class: 'live small muted' });
  const frameNote = h('span', { class: 'frame-note' }, 'Offline: no live picture');
  // Large view: the picture over the whole window, and the whole display where the browser allows.
  let large = false;
  const closeLarge = h('button', { onclick: () => setLarge(false) }, 'Close');
  // Remote touch is off until asked for, every time the page opens, so a stray click on the
  // picture doesn't press something on the panel (Decision 33).
  let touchOn = false;
  const touchButton = () =>
    h(
      'button',
      {
        class: 'touch-toggle',
        type: 'button',
        title: 'Clicks, drags and typing on the picture go to the panel while this is on',
        onclick: () => setTouch(!touchOn),
      },
      icon(ICON_TOUCH),
      h('span', {}),
    );
  const touchBtns = has('input') ? [touchButton(), touchButton()] : [];
  const largeBar = h('div', { class: 'large-bar' }, touchBtns[1], closeLarge);
  const screenBox = h(
    'div',
    { class: 'screen-box' },
    screen,
    ...cameras.map((c) => c.img),
    frameNote,
    largeBar,
  );
  function setTouch(on) {
    touchOn = on;
    syncMedia();
    if (on && shown === 'screen') screen.focus();
    else screen.blur();
  }
  const largeBtn = h(
    'button',
    {
      class: 'icon-button framed',
      onclick: () => setLarge(true),
      title: 'Large view',
      'aria-label': 'Large view',
    },
    icon(ICON_EXPAND),
  );
  function setLarge(on) {
    if (large === on) return;
    large = on;
    screenBox.classList.toggle('large', on);
    document.documentElement.style.overflow = on ? 'hidden' : '';
    if (on) screenBox.requestFullscreen?.().catch(() => {});
    else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    syncMedia(); // a sharper picture while it is large
  }
  const onFullscreenChange = () => {
    if (!document.fullscreenElement) setLarge(false);
  };
  document.addEventListener('fullscreenchange', onFullscreenChange);
  const inputHint = h(
    'p',
    { class: 'small muted', hidden: true },
    'Click or drag on the picture to touch the panel; typing and pasting go to it while the picture is selected.',
  );
  // Pictures stream only while the Overview is in front and the window is visible.
  let restarts = 0; // in the address, or the browser shows the picture it has, which stopped
  let left = false; // the page: answers that come after it mustn't start a picture again
  function syncMedia() {
    if (left) return;
    const visible = document.visibilityState === 'visible' && d.online && tab === 'overview';
    const want = (on, img, path) => {
      const src = on && visible ? `/api/v1/devices/${enc}/${path}&n=${restarts}` : '';
      if ((img.getAttribute('src') ?? '') !== src) {
        if (src) img.src = src;
        else img.removeAttribute('src');
      }
      img.hidden = !on || !d.online;
    };
    want(shown === 'screen', screen, `screen.mjpeg?fps=4&maxWidth=${large ? 1920 : 1024}`);
    for (const c of cameras)
      want(
        shown === c.id,
        c.img,
        `camera.mjpeg?fps=4&maxWidth=${large ? 1280 : 640}&cameraId=${encodeURIComponent(c.id)}`,
      );
    for (const s of sources) {
      s.btn.setAttribute('aria-pressed', String(s.id === shown));
      s.btn.disabled = !d.online;
    }
    const canTouch = has('input') && shown === 'screen' && d.online;
    const touch = canTouch && touchOn;
    for (const b of touchBtns) {
      b.hidden = !canTouch;
      b.setAttribute('aria-pressed', String(touchOn));
      b.lastChild.textContent = touchOn ? 'Touch on' : 'Touch off';
    }
    screen.classList.toggle('remote', touch);
    screen.tabIndex = touch ? 0 : -1;
    liveLabel.textContent = d.online ? 'Live' : 'Not live';
    liveLabel.classList.toggle('on', d.online);
    inputHint.hidden = !touch;
    frameNote.hidden = d.online;
    screenBox.classList.toggle('offline', !d.online);
    largeBtn.hidden = !d.online;
    if (!d.online) setLarge(false);
  }
  document.addEventListener('visibilitychange', syncMedia);
  const pictures = [screen, ...cameras.map((c) => c.img)];
  /** Starts the pictures again: they stopped without the browser noticing. */
  const restartMedia = () => {
    restarts += 1;
    syncMedia();
  };
  for (const img of pictures)
    img.addEventListener('error', () => {
      const src = img.getAttribute('src');
      setTimeout(() => src && img.getAttribute('src') === src && restartMedia(), 5000);
    });

  // Remote touch and keys on the live screen (protocol Decision 17). Commands go strictly in
  // order, and a drag sends only its latest point while the previous one is on its way.
  const sendCmd = (name, params) => cmd(name, params, { audit: false });
  if (has('input')) {
    screen.draggable = false;
    let chain = Promise.resolve();
    let pendingMove = null;
    let lastError = 0;
    const failed = (err) => {
      if (Date.now() - lastError > 3000) toast(err.message, true);
      lastError = Date.now();
    };
    const send = (name, params) => {
      pendingMove = null; // a later move comes after this, not in place of an earlier one
      chain = chain.then(() => sendCmd(name, params)).catch(failed);
    };
    const sendMove = (point) => {
      if (pendingMove) return void (pendingMove.point = point);
      const move = (pendingMove = { point });
      chain = chain
        .then(() => {
          if (pendingMove === move) pendingMove = null;
          return sendCmd('input.touch', { action: 'move', ...move.point });
        })
        .catch(failed);
    };
    // Where in the picture, as fractions; null outside it (the picture is letterboxed).
    const pointAt = (ev) => {
      const r = screen.getBoundingClientRect();
      const nw = screen.naturalWidth;
      const nh = screen.naturalHeight;
      if (!nw || !nh) return null;
      const scale = Math.min(r.width / nw, r.height / nh);
      const x = (ev.clientX - r.left - (r.width - nw * scale) / 2) / (nw * scale);
      const y = (ev.clientY - r.top - (r.height - nh * scale) / 2) / (nh * scale);
      return { x, y };
    };
    const clamp = ({ x, y }) => ({
      x: Math.min(1, Math.max(0, x)),
      y: Math.min(1, Math.max(0, y)),
    });
    let down = false;
    screen.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !touchOn) return;
      ev.preventDefault();
      screen.focus();
      const p = pointAt(ev);
      if (!p || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return;
      down = true;
      screen.setPointerCapture(ev.pointerId);
      send('input.touch', { action: 'down', ...p });
    });
    screen.addEventListener('pointermove', (ev) => {
      const p = down && pointAt(ev);
      if (p) sendMove(clamp(p));
    });
    const lift = (ev) => {
      if (!down) return;
      down = false;
      const p = pointAt(ev);
      send('input.touch', { action: 'up', ...clamp(p ?? { x: 0, y: 0 }) });
    };
    screen.addEventListener('pointerup', lift);
    screen.addEventListener('pointercancel', lift);
    const named = new Set([
      'Enter',
      'Backspace',
      'Delete',
      'Tab',
      'Escape',
      'ArrowLeft',
      'ArrowRight',
      'ArrowUp',
      'ArrowDown',
      'Home',
      'End',
      'PageUp',
      'PageDown',
    ]);
    screen.addEventListener('keydown', (ev) => {
      if (!touchOn) return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return; // shortcuts stay in this browser; paste below
      if (named.has(ev.key)) send('input.key', { key: ev.key });
      else if ([...ev.key].length === 1) send('input.key', { text: ev.key });
      else return;
      ev.preventDefault();
    });
    screen.addEventListener('paste', (ev) => {
      if (!touchOn) return;
      const text = ev.clipboardData?.getData('text') ?? '';
      ev.preventDefault();
      // input.key takes at most 1000 characters at a time.
      const chars = [...text];
      for (let i = 0; i < chars.length; i += 1000)
        send('input.key', { text: chars.slice(i, i + 1000).join('') });
    });
  }

  // ------------------------------------------------------------------ overview: what it shows
  // Opening a page once isn't saved; the start page is on the Settings tab.
  const showTitle = h('div', { class: 'showing-title' });
  const showUrl = h('div', { class: 'mono small muted break' });
  const openUrl = h('input', {
    type: 'url',
    placeholder: 'https://…',
    'aria-label': 'Page to open once',
  });
  const openForm = h(
    'form',
    {
      class: 'stack open-once',
      hidden: true,
      onsubmit: action(async (ev) => {
        ev.preventDefault();
        if (!openUrl.reportValidity()) return;
        await cmd('kiosk.loadUrl', { url: openUrl.value });
        openUrl.value = '';
        openForm.hidden = true;
      }, 'Page opened'),
    },
    h('div', { class: 'url-row' }, openUrl, h('button', { type: 'submit' }, 'Open')),
    h(
      'span',
      { class: 'small muted' },
      'Not saved: the panel goes back to its start page when its settings change or it restarts.',
    ),
  );
  const openOnceBtn = h(
    'button',
    {
      class: 'link',
      type: 'button',
      onclick: () => {
        openForm.hidden = !openForm.hidden;
        if (!openForm.hidden) openUrl.focus();
      },
    },
    'Open another page once',
  );
  const showing = h(
    'div',
    { class: 'showing' },
    h('div', { class: 'grow' }, h('div', { class: 'small muted' }, 'Showing'), showTitle, showUrl),
    h(
      'div',
      { class: 'row links' },
      openOnceBtn,
      h('a', { href: '#settings' }, 'Change start page'),
    ),
  );

  // ------------------------------------------------------------------ overview: recently
  // The panel's recent events (kept by the controller, Decision 32) and its history from the
  // audit log, newest first, in words.
  let recentEvents = d.recentEvents ?? [];
  let recentAudit = [];
  const recentList = h('ol', { class: 'recent' });
  const isRecent = (e) => {
    if (e.type === 'deployment') return false; // the audit log has these, also after a restart
    if (e.type === 'device.config.applied' && e.ok) return false; // the change itself is listed
    if (e.event === 'person' && e.data?.present !== true) return false;
    if (e.event === 'agent.log' && !['warn', 'error'].includes(e.data?.level)) return false;
    return !describeEvent(e.type, e).routine;
  };
  function renderRecent() {
    const fromEvents = recentEvents.filter(isRecent).map((e) => ({
      ts: e.ts,
      text: describeEvent(e.type, e).text,
      who: null,
      tone: eventTone(e.type, e),
    }));
    const fromAudit = recentAudit
      .filter((e) => !LOOKING.has(e.action))
      .map((e) => ({
        ts: e.ts,
        text: describeAudit(e),
        who:
          e.actor === 'controller' || e.actor === 'detection' ? null : `by ${actorLabel(e.actor)}`,
        tone: e.result?.ok === false ? 'error' : 'accent',
      }));
    const items = [...fromEvents, ...fromAudit]
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
      .slice(0, 6);
    recentList.replaceChildren(
      ...(items.length
        ? items.map((e) =>
            h(
              'li',
              {},
              h('span', { class: 'small muted nowrap', title: fmtTime(e.ts) }, fmtWhen(e.ts)),
              h('span', { class: `mark ${e.tone}` }),
              h(
                'span',
                {},
                e.text,
                e.who ? h('span', { class: 'small muted' }, ` ${e.who}`) : null,
              ),
            ),
          )
        : [h('li', { class: 'empty small muted' }, 'Nothing yet since the controller started.')]),
    );
  }
  const reloadAudit = debounce(async () => {
    ({ entries: recentAudit } = await api(`/audit?deviceId=${enc}&limit=200`).catch(() => ({
      entries: recentAudit,
    })));
    renderRecent();
  }, 300);

  // ------------------------------------------------------------------ overview: screen
  // Nothing here is saved: the saved brightness and schedule are on the Settings tab.
  const screenLine = h('div', { class: 'small muted' });
  const powerSwitch = h(
    'button',
    {
      class: 'switch',
      role: 'switch',
      'aria-label': 'Screen on',
      onclick: action(async () => {
        const on = d.state?.screen?.on === false;
        await cmd('display.setPower', { on });
        toast(on ? 'Screen on' : 'Screen off');
      }),
    },
    h('span'),
  );
  const nowBrightness = h('input', {
    type: 'range',
    min: 0,
    max: 100,
    'aria-label': 'Brightness now',
  });
  const nowBrightnessLabel = h('strong', {});
  nowBrightness.addEventListener(
    'input',
    () => (nowBrightnessLabel.textContent = `${nowBrightness.value}%`),
  );
  nowBrightness.addEventListener(
    'change',
    action(() => cmd('display.setBrightness', { value: Number(nowBrightness.value) })),
  );
  const brightHint = h('div', { class: 'small muted' });
  const scheduleBox = h('div', { class: 'schedule' });
  const screenFacts = h('dl', { class: 'kv small' });
  const screenCard = h(
    'section',
    { class: 'card' },
    h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, 'Screen'), screenLine), powerSwitch),
    h(
      'label',
      { class: 'bright' },
      h('span', { class: 'small muted' }, 'Brightness now'),
      nowBrightnessLabel,
    ),
    nowBrightness,
    brightHint,
    scheduleBox,
    screenFacts,
    h('a', { class: 'small more-link', href: '#settings' }, 'Screen settings →'),
  );

  // Today's brightness as this panel's agent works it out.
  const dayOf = (config, now) => brightnessDay(config, now, Date.now(), has('display.sun'));
  function drawSchedule(config, now) {
    if (!config || !usesSchedule(config)) return scheduleBox.replaceChildren();
    scheduleBox.replaceChildren(
      h('div', { class: 'small muted' }, 'Brightness today'),
      ...scheduleBar(dayOf(config, now), now),
    );
  }

  // ------------------------------------------------------------------ overview: health
  const healthNote = h('span', { class: 'small muted' });
  const vitals = h('div', { class: 'vitals' });
  const detailsBox = h('dl', { class: 'kv small' });
  const healthCard = h(
    'section',
    { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Health'), healthNote),
    vitals,
    h('details', { class: 'more-details' }, h('summary', {}, 'More details'), detailsBox),
  );
  const vital = ({ label, value, sub, tone, meter }) => {
    const bar = meter != null && h('b');
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, meter))}%`;
    return h(
      'div',
      { class: `vital ${tone ?? ''}` },
      h('div', { class: 'small muted' }, label),
      h('div', { class: 'vital-value' }, value),
      bar && h('div', { class: 'meter' }, bar),
      sub && h('div', { class: 'small muted vital-sub' }, sub),
    );
  };

  // ------------------------------------------------------------------ the page, from the state
  let bannersKey = null;
  function renderState() {
    const s = d.state ?? {};
    const cfg = d.config;
    dot.className = `dot ${d.online ? 'on' : ''}`;
    dot.title = d.online ? 'Online' : 'Offline';

    // What needs attention: what happened, then what to do (design.md §7).
    const banner = (tone, heading, text, ...actions) =>
      h(
        'div',
        { class: `banner ${tone}`, role: tone === 'error' ? 'alert' : null },
        h('span', { class: 'banner-mark', 'aria-hidden': 'true' }, '!'),
        h('div', { class: 'grow' }, h('strong', {}, heading), h('div', { class: 'small' }, text)),
        actions.length ? h('div', { class: 'row' }, ...actions) : null,
      );
    const list = [];
    const keys = [];
    if (s.kiosk?.lastError && d.online) {
      const retry = cfg?.kiosk?.reloadOnErrorS;
      keys.push(['page', s.kiosk.lastError, retry]);
      list.push(
        banner(
          'error',
          'The page isn’t loading',
          `${s.kiosk.lastError}. ${retry === 0 ? 'It won’t try again by itself.' : retry ? `It tries again every ${fmtDuration(retry)}.` : ''}`,
          h(
            'button',
            {
              class: 'small primary',
              onclick: action(() => cmd('kiosk.reload'), 'Page reloaded'),
            },
            'Reload now',
          ),
          h('a', { class: 'button small', href: '#settings' }, 'Check the start page'),
        ),
      );
    }
    if (configErrors) {
      keys.push(['config', configErrors]);
      list.push(
        banner(
          'error',
          'The panel refused its settings',
          configErrors.map((e) => `${e.path} ${e.message}`).join('; '),
          h('a', { class: 'button small', href: '#settings' }, 'Open Settings'),
        ),
      );
    }
    const level = s.battery?.level;
    if (d.online && level != null && level < 25 && s.battery.charging === false) {
      keys.push(['battery', level]);
      list.push(
        banner(
          'warn',
          `Battery at ${level}% and not charging`,
          'Check that the charger is plugged in.',
        ),
      );
    }
    const problems = list.length;
    if (!d.online) {
      keys.unshift(['offline', d.lastSeenAt]);
      list.unshift(
        banner(
          'warn',
          `${d.name} has been offline since ${fmtWhen(d.lastSeenAt)}`,
          'Changes you make are saved and reach it when it’s back.',
        ),
      );
    }
    // Status reports come every few seconds: keep the drawn banners, and a click on one, if
    // nothing in them changed.
    const key = JSON.stringify([d.name, keys]);
    if (key !== bannersKey) {
      bannersKey = key;
      notices.replaceChildren(...list);
    }

    verdict.className = `verdict ${!d.online ? 'muted' : problems ? 'error' : 'ok'}`;
    verdict.textContent = !d.online
      ? 'Offline'
      : problems
        ? `${problems} ${problems === 1 ? 'thing needs' : 'things need'} attention`
        : 'All good';
    subline.textContent = [
      d.online ? 'Online' : `Last seen ${ago(d.lastSeenAt)}`,
      platformName(d.platform),
      d.model,
    ]
      .filter(Boolean)
      .join(' · ');
    reloadBtn.disabled = !d.online;
    for (const b of menuItems) if (b.tagName === 'BUTTON') b.disabled = !d.online;

    // What it shows
    showTitle.textContent = s.kiosk?.lastError
      ? 'An error page'
      : s.kiosk?.title || (s.kiosk?.url ? 'Untitled page' : '—');
    showUrl.textContent = s.kiosk?.url ?? '';
    openOnceBtn.disabled = !d.online;
    if (!d.online) openForm.hidden = true;

    // Screen
    const on = s.screen?.on;
    screenLine.textContent = !d.online
      ? 'Unknown while offline'
      : on === false
        ? `Off (${cfg?.display?.offMode === 'off' ? 'backlight off' : 'black screen'})`
        : `${on === null || on === undefined ? 'Probably on' : 'On'} · ${pct(s.screen?.brightness)}`;
    powerSwitch.setAttribute('aria-checked', String(d.online && on !== false));
    powerSwitch.disabled = !d.online || !has('display.power');
    if (document.activeElement !== nowBrightness && s.screen?.brightness != null) {
      nowBrightness.value = s.screen.brightness;
      nowBrightnessLabel.textContent = `${s.screen.brightness}%`;
    }
    nowBrightness.disabled = !d.online || !has('display.brightness');
    const now = localMinutes(cfg?.timezone ?? 'UTC');
    if (cfg) {
      const day = dayOf(cfg, now);
      const plan = day.at(now);
      const shift = has('display.light') ? roomShift(cfg, s.screen?.lightLux) : null;
      const wanted = roomBrightness(cfg, plan, now, shift);
      const fade = nextFade(day, now);
      const shown = s.screen?.brightness;
      // An agent follows a fade in steps, and the room's light later than its reading is shown.
      const near = (fade?.under ? 4 : 1) + (shift === null ? 0 : 5);
      const asSet = shown == null || Math.abs(shown - wanted) <= near;
      const room = shift === null || shown == null ? 0 : shown - plan;
      const roomText =
        Math.abs(room) > 1
          ? ` ${Math.abs(room)}% ${room > 0 ? 'brighter' : 'darker'} for the light in the room.`
          : '';
      // It takes a few minutes to follow a lamp, and looks set by hand until then.
      const moving = !asSet && shift !== null && Math.abs(shown - plan) <= 20;
      // A brightness set by hand outlasts the fade it was set in.
      const ends = asSet ? fade : fade?.under ? nextFade(day, fade.to) : fade;
      const change =
        ends &&
        (day.fades
          ? `fades to ${ends.value}% from ${fmtMinutes(ends.from)}`
          : `goes to ${ends.value}% at ${fmtMinutes(ends.from)}`);
      brightHint.textContent = !d.online
        ? ''
        : moving
          ? `Going to ${wanted}% for the light in the room, unless you set it by hand.`
          : !asSet
            ? change
              ? `For now, not saved: until it ${change}.`
              : `For now, not saved: the setting is ${wanted}%.`
            : fade?.under && day.fades
              ? `Fading to ${fade.value}% until ${fmtMinutes(fade.to)}.${roomText}`
              : change
                ? `As set.${roomText} ${capitalize(change)}.`
                : `As set.${roomText}`;
    }
    drawSchedule(cfg, now);
    showRoomLight();
    const timeout = cfg?.display?.screenTimeoutS;
    const watching = cfg?.detection?.cameraId != null;
    const facts = [
      h('dt', {}, 'Turns off'),
      h(
        'dd',
        {},
        timeout ? `After ${fmtDuration(timeout)} without a touch` : timeout === 0 ? 'Never' : '—',
      ),
      h('dt', {}, 'Last touched'),
      h('dd', {}, s.lastInteractionAt ? ago(s.lastInteractionAt) : 'Not since it started'),
      watching && h('dt', {}, 'Someone there'),
      watching &&
        h('dd', {}, d.lastPersonAt ? ago(d.lastPersonAt) : 'Not since the controller started'),
    ];
    screenFacts.replaceChildren(...facts.filter(Boolean));

    // Health: a verdict in words, the number beside it.
    const net = s.network;
    const sys = s.system ?? {};
    const newest = newestFor(artifacts, d.platform);
    const tiles = [];
    if (level != null) {
      const charging = s.battery.charging;
      tiles.push({
        label: 'Battery',
        value: `${level}%${charging ? ' · Charging' : charging === false ? ' · Not charging' : ''}`,
        meter: level,
        tone: level < 15 ? 'error' : level < 25 && !charging ? 'warn' : 'ok',
        sub:
          d.platform === 'linux' && cfg?.linux?.chargeLimit < 100
            ? `Stops charging at ${cfg.linux.chargeLimit}%`
            : s.battery.health
              ? `Health: ${s.battery.health}`
              : null,
      });
    }
    const strength = signal(net?.rssiDbm);
    if (net?.ssid)
      tiles.push({
        label: 'Wi-Fi',
        value: strength ? capitalize(strength) : 'Connected',
        tone: strength === 'weak' || strength === 'very weak' ? 'warn' : '',
        sub: [net.ssid, net.rssiDbm != null ? `${net.rssiDbm} dBm` : null]
          .filter(Boolean)
          .join(' · '),
      });
    else if (net?.ip) tiles.push({ label: 'Network', value: 'Wired', sub: net.ip });
    tiles.push(
      newest && d.agentVersion && newest.version !== d.agentVersion
        ? {
            label: 'Software',
            value: 'Update ready',
            tone: 'accent',
            sub: h(
              'span',
              {},
              `${d.agentVersion} → ${newest.version} · `,
              h('a', { href: '/updates' }, 'Install'),
            ),
          }
        : {
            label: 'Software',
            value: newest ? 'Up to date' : (d.agentVersion ?? '—'),
            sub: newest ? `Panelkeeper ${d.agentVersion}` : 'Panelkeeper app',
          },
    );
    if (sys.storageFreeMb != null)
      tiles.push({
        label: 'Storage',
        value: `${fmtMb(sys.storageFreeMb)} free`,
        tone: sys.storageFreeMb < 500 ? 'warn' : '',
        sub: sys.memFreeMb != null ? `Memory ${fmtMb(sys.memFreeMb)} free` : null,
      });
    if (sys.cpuTempC != null)
      tiles.push({
        label: 'Temperature',
        value: `${sys.cpuTempC} °C`,
        tone: sys.cpuTempC >= 80 ? 'warn' : '',
        sub: sys.cpuTempC >= 80 ? 'Hot' : sys.cpuTempC >= 70 ? 'Warm' : 'Normal',
      });
    if (s.screen?.lightLux != null)
      tiles.push({
        label: 'Light in the room',
        value: `${s.screen.lightLux} lux`,
        sub: 'At the tablet',
      });
    if (sys.uptimeS != null)
      tiles.push({
        label: 'Running for',
        value: fmtUptime(sys.uptimeS),
        sub: `Since ${fmtShort(new Date(Date.now() - sys.uptimeS * 1000).toISOString())}`,
      });
    vitals.classList.toggle('stale', !d.online);
    vitals.replaceChildren(...tiles.map(vital));
    healthNote.textContent = d.online ? '' : 'As last reported';

    // Technical details
    detailsBox.replaceChildren(
      ...[
        ['Model', d.model ?? '—'],
        ['System', d.os ?? platformName(d.platform)],
        ['App version', d.agentVersion ?? '—', true],
        ['IP address', net?.ip ?? '—', true],
        ['Panel id', d.id, true],
        [
          'Battery health',
          [
            s.battery?.health,
            s.battery?.temperatureC != null ? `${s.battery.temperatureC} °C` : null,
          ]
            .filter(Boolean)
            .join(', ') || '—',
        ],
        [
          'Settings version',
          `v${d.configVersion ?? '?'}, the panel has v${d.appliedConfigVersion ?? '?'}`,
        ],
        // Agents from before the reading leave it out.
        s.screen?.lightLux === null && ['Light sensor', 'None found'],
        ['Capabilities', d.capabilities.join(', ') || '—', true],
      ]
        .filter(Boolean)
        .flatMap(([k, v, mono]) => [
          h('dt', {}, k),
          h('dd', { class: mono ? 'mono break' : '' }, v),
        ]),
    );
    syncMedia();
    renderApplyState();
  }

  // ------------------------------------------------------------------ settings
  // A control for every config field, in sections by what they are for. Each saves only its own
  // field (a merge patch), so two people changing different settings don't undo each other.
  const configAt = (path) => path.split('.').reduce((o, k) => o?.[k], d.config);
  const patchFor = (path, value) => path.split('.').reduceRight((v, k) => ({ [k]: v }), value);
  let versions = { configVersion: d.configVersion, appliedVersion: d.appliedConfigVersion };
  let lastSaved = null; // { path, at }: the row that says "Saved" for a moment
  // The fields the panel refused, by dotted path (`config.applied.errors[].path` is a JSON Pointer).
  const refused = () =>
    new Map(
      (configErrors ?? []).map((e) => [e.path.replace(/^\//, '').replaceAll('/', '.'), e.message]),
    );
  // Draws the settings again afterwards, also after a refusal, so they show what is saved.
  const saveConfig = (patch, path, okText) =>
    action(async () => {
      try {
        await api(`/devices/${enc}/config`, { method: 'PATCH', body: patch });
        lastSaved = { path, at: Date.now() };
        setTimeout(() => {
          if (lastSaved?.path === path)
            document.querySelector('.set-row.saved')?.classList.remove('saved');
        }, 2500);
      } finally {
        await loadConfig({ redraw: true }).catch(() => {});
      }
    }, okText)();

  /** A line of a section: what it sets and a hint on the left, the control on the right. */
  const row = (path, label, control, hint, { wide } = {}) => {
    // Also what is inside it, such as display.schedule.0.from.
    const why = [...refused()].find(([p]) => p === path || p.startsWith(`${path}.`))?.[1];
    const saved = lastSaved?.path === path && Date.now() - lastSaved.at < 2500;
    const id = `set-${path.replaceAll('.', '-')}`;
    const field = control.matches('.range-row') ? control.querySelector('input') : control;
    if (!field.id && field.matches('input, select, textarea, .switch')) field.id = id;
    return h(
      'div',
      { class: `set-row ${wide ? 'wide' : ''} ${saved ? 'saved' : ''} ${why ? 'refused' : ''}` },
      h(
        'div',
        { class: 'set-label' },
        h('label', { for: id }, label, h('span', { class: 'saved-mark small' }, 'Saved')),
        hint && h('div', { class: 'small muted' }, hint),
        why && h('div', { class: 'small error' }, `The panel refused this: ${why}`),
      ),
      h('div', { class: 'set-control' }, control),
    );
  };
  const textControl = (path, { type = 'text', list, placeholder } = {}) => {
    const input = h('input', { type, value: configAt(path) ?? '', list, placeholder });
    input.addEventListener('change', () => {
      if (input.reportValidity()) saveConfig(patchFor(path, input.value.trim()), path);
    });
    return input;
  };
  const timeControl = (path, label) => {
    const input = timeInput(configAt(path) ?? '00:00', label);
    input.addEventListener('change', () => saveConfig(patchFor(path, input.value), path));
    return input;
  };
  /** An on/off switch; `confirmOn` asks before turning it on. */
  const switchControl = (path, label, { confirmOn, disabled } = {}) => {
    const on = configAt(path) === true;
    return h(
      'button',
      {
        class: 'switch',
        role: 'switch',
        type: 'button',
        'aria-checked': String(on),
        'aria-label': label,
        disabled,
        onclick: () => {
          if (!on && confirmOn && !confirm(confirmOn)) return;
          saveConfig(patchFor(path, !on), path);
        },
      },
      h('span'),
    );
  };
  /** A select over [value, text] options; a saved value that isn't one of them is added. */
  const selectControl = (path, options, { after, other } = {}) => {
    const current = configAt(path) ?? options[0][0];
    const all = options.some(([v]) => v === current)
      ? options
      : [...options, [current, other?.(current) ?? String(current)]];
    const select = h(
      'select',
      {},
      ...all.map(([value, text]) => h('option', { value: JSON.stringify(value) }, text)),
    );
    select.value = JSON.stringify(current);
    select.addEventListener('change', () => {
      saveConfig(patchFor(path, JSON.parse(select.value)), path);
      after?.();
    });
    return select;
  };
  const rangeControl = (path, label) => {
    const value = configAt(path) ?? 0;
    const input = h('input', { type: 'range', min: 0, max: 100, value, 'aria-label': label });
    const shown = h('strong', { class: 'range-value' }, `${value}%`);
    input.addEventListener('input', () => (shown.textContent = `${input.value}%`));
    input.addEventListener('change', () => saveConfig(patchFor(path, Number(input.value)), path));
    return h('div', { class: 'range-row' }, input, shown);
  };
  /** A section of the Settings tab; its rows that don't apply are false and left out. */
  const section = (heading, intro, ...rows) =>
    h(
      'section',
      { class: 'card set-section', 'data-heading': heading },
      h('h2', {}, heading),
      intro && h('p', { class: 'small muted set-intro' }, intro),
      ...rows.filter(Boolean),
    );

  // display.schedule: a list saved whole, because a merge patch replaces arrays. The bar under it
  // shows the day it makes.
  const scheduleEditor = () => {
    const rows = (configAt('display.schedule') ?? []).map((e) => ({ ...e }));
    const save = () => saveConfig({ display: { schedule: rows } }, 'display.schedule');
    const lines = rows.map((e, i) => {
      const from = timeInput(e.from, 'From');
      const to = timeInput(e.to, 'To');
      const level = h('input', {
        type: 'number',
        min: 0,
        max: 100,
        required: true, // empty would count as 0
        value: e.brightness,
        'aria-label': 'Brightness in percent',
      });
      const changed = () => {
        if (!level.reportValidity()) return;
        Object.assign(e, { from: from.value, to: to.value, brightness: Number(level.value) });
        save();
      };
      for (const x of [from, to, level]) x.addEventListener('change', changed);
      return h(
        'div',
        { class: 'sched' },
        h('span', {}, h('span', {}, 'From', from), h('span', {}, 'to', to)),
        h('span', {}, 'at', level, '%'),
        h(
          'button',
          {
            class: 'small',
            type: 'button',
            onclick: () => {
              rows.splice(i, 1);
              save();
            },
          },
          'Remove',
        ),
      );
    });
    return h(
      'div',
      { class: 'sched-editor' },
      ...lines,
      h(
        'div',
        {},
        h(
          'button',
          {
            class: 'small',
            type: 'button',
            onclick: () => {
              rows.push(
                rows.length
                  ? { from: '18:00', to: '23:00', brightness: 40 }
                  : { from: '23:00', to: '06:30', brightness: 5 },
              );
              save();
            },
          },
          rows.length ? 'Add a time' : 'Add a night',
        ),
      ),
      d.config && usesSchedule(d.config)
        ? h(
            'div',
            { class: 'sched-preview' },
            ...scheduleBar(dayOf(d.config, localMinutes(d.config.timezone)), null),
          )
        : null,
    );
  };

  const locationControl = () => {
    const input = h('input', {
      id: 'set-location',
      value: locationText(configAt('location')),
      placeholder: locationText(info.defaultLocation) || '52.5, 13.4',
      inputmode: 'text',
      autocomplete: 'off',
    });
    input.addEventListener('input', () => input.setCustomValidity(''));
    input.addEventListener('change', () => {
      const text = input.value.trim();
      const m = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(text);
      const [latitude, longitude] = [Number(m?.[1]), Number(m?.[2])];
      const ok = !text || (m && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180);
      input.setCustomValidity(ok ? '' : 'Latitude and longitude, such as 52.5, 13.4');
      if (input.reportValidity())
        saveConfig({ location: text ? { latitude, longitude } : null }, 'location');
    });
    return h(
      'div',
      { class: 'place' },
      input,
      h(
        'button',
        {
          type: 'button',
          onclick: () =>
            choosePlace({
              intro: 'Tap the map. The brightness follows the sun there.',
              saveText: 'Save',
              save: (place) => saveConfig({ location: place }, 'location'),
            }),
        },
        'Choose on a map',
      ),
    );
  };
  /** Where another panel is: most likely in the same house. */
  const otherPlace = async () => {
    const { devices } = await api('/devices');
    for (const other of devices.filter((x) => x.id !== id)) {
      const { config } = await api(`/devices/${encodeURIComponent(other.id)}/config`);
      if (config.location) return config.location;
    }
    return null;
  };
  const choosePlace = ({ intro, saveText, save }) =>
    action(async () => {
      const { pickPlace } = await import('/ui/map.js');
      const place = await pickPlace({
        h,
        title: `Where is ${d.name}?`,
        intro,
        saveText,
        place: configAt('location') ?? info.defaultLocation ?? (await otherPlace()),
        timeZone: configAt('timezone'),
      });
      if (place) save(place);
    })();
  /** When the sun is up today, in the panel's time; null where it doesn't rise or set. */
  const sunTimes = () => {
    const l = configAt('location');
    if (!l) return null;
    const now = localMinutes(configAt('timezone'));
    const up = (m) =>
      sunElevation(Date.now() + (m - now) * 60_000, l.latitude, l.longitude) > -0.83;
    const times = Array.from({ length: 1440 }, (_, m) => m);
    const rise = times.find((m) => up(m) && !up(m - 1));
    const set = times.find((m) => !up(m) && up(m - 1));
    return rise === undefined || set === undefined
      ? null
      : `Today the sun is up from ${fmtMinutes(rise)} to ${fmtMinutes(set)}.`;
  };
  // It needs to know where the panel is, so turning it on without a location asks for that first.
  const followSunControl = () => {
    const on = configAt('display.sun.follow') === true && Boolean(configAt('location'));
    return h(
      'button',
      {
        class: 'switch',
        role: 'switch',
        type: 'button',
        'aria-checked': String(on),
        'aria-label': 'Follow the sun',
        disabled: !has('display.sun'),
        onclick: () => {
          const follow = (more = {}) =>
            saveConfig({ display: { sun: { follow: !on } }, ...more }, 'display.sun.follow');
          if (on || configAt('location')) return follow();
          return choosePlace({
            intro: 'Tap the map, so the panel knows when the sun sets there.',
            saveText: 'Save and turn on',
            save: (location) => follow({ location }),
          });
        },
      },
      h('span'),
    );
  };

  // Teaching a panel its room: what its sensor reads with the lights on, and with them off.
  const roomNow = h('strong', {});
  const roomButtons = [
    ['brightLux', 'Lights are on now'],
    ['darkLux', 'Lights are off now'],
  ].map(([key, text]) =>
    h(
      'button',
      {
        type: 'button',
        onclick: () =>
          saveConfig({ display: { light: { [key]: d.state.screen.lightLux } } }, 'display.light'),
      },
      text,
    ),
  );
  const showRoomLight = () => {
    const lux = d.online ? d.state?.screen?.lightLux : null;
    roomNow.textContent = lux == null ? 'No reading now' : `Now ${lux} lux`;
    for (const b of roomButtons) b.disabled = lux == null;
  };
  const teachControl = () => {
    showRoomLight();
    return h('div', { class: 'teach' }, roomNow, ...roomButtons);
  };
  /** What the panel knows of its room, and what is still to do. */
  const taught = () => {
    const { darkLux, brightLux } = configAt('display.light') ?? {};
    const known = [
      brightLux != null && `Lights on: ${brightLux} lux.`,
      darkLux != null && `Lights off: ${darkLux} lux.`,
    ].filter(Boolean);
    if (known.length < 2)
      return [
        'When it is dark outside, turn the lights on, wait half a minute and tap the first button. Then the same with the lights off.',
        ...known,
      ].join(' ');
    if (brightLux <= darkLux)
      return `${known.join(' ')} It can’t tell them apart like this, so it ignores the light in the room. Do both again after dark.`;
    if (1 + brightLux < 2 * (1 + darkLux))
      return `${known.join(' ')} That is close together, so small changes will show. Doing both again after dark may help.`;
    return known.join(' ');
  };

  // android.hiddenPackages: one package per line, saved whole.
  const packagesControl = () => {
    const area = h('textarea', { rows: 3, spellcheck: 'false' });
    area.value = (configAt('android.hiddenPackages') ?? []).join('\n');
    area.addEventListener('change', () => {
      const list = area.value.split(/[\s,]+/).filter(Boolean);
      saveConfig({ android: { hiddenPackages: list } }, 'android.hiddenPackages');
    });
    return area;
  };

  // android.maintenancePin is stored as a hash (05-agent-android.md Decision 6). It is made here,
  // in the browser, in hash-pin's format, so the PIN itself never leaves the page.
  const pinControl = () => {
    const set = configAt('android.maintenancePin') != null;
    return h(
      'div',
      { class: 'row' },
      h('span', { class: set ? 'ok' : 'muted' }, set ? 'Set' : 'Not set'),
      h(
        'button',
        {
          class: 'small',
          type: 'button',
          onclick: action(async () => {
            // The tablet's PIN pad takes no more than 12.
            const pin = prompt('New maintenance PIN (6 to 12 digits)');
            if (pin === null) return;
            if (!/^\d{6,12}$/.test(pin)) throw new Error('Use 6 to 12 digits.');
            if (!crypto.subtle) throw new Error('Open this page over https:// to set a PIN.');
            const maintenancePin = await hashPin(pin);
            await saveConfig(
              { android: { maintenancePin } },
              'android.maintenancePin',
              'PIN saved',
            );
          }),
        },
        set ? 'Change' : 'Set',
      ),
      set &&
        h(
          'button',
          {
            class: 'small',
            type: 'button',
            onclick: () => {
              if (confirm('Remove the PIN? Nobody can leave kiosk mode at the tablet then.'))
                saveConfig(
                  { android: { maintenancePin: null } },
                  'android.maintenancePin',
                  'PIN removed',
                );
            },
          },
          'Remove',
        ),
    );
  };

  const zones =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const zoneList = h('datalist', { id: 'tz-list' }, ...zones.map((z) => h('option', { value: z })));
  const where = [
    ['auto', 'Automatic'],
    ['tablet', 'The tablet'],
    ['controller', 'The controller'],
  ];
  const zooms = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3].map((z) => [
    z,
    `${Math.round(z * 100)}%`,
  ]);
  const afterText = (s) => (s === 0 ? 'Never' : `After ${fmtDuration(s)}`);
  const retries = [0, 10, 30, 60, 300, 900].map((s) => [s, afterText(s)]);
  const intervals = [10, 30, 60, 300, 900, 1800, 3600].map((s) => [s, fmtDuration(s)]);
  const timeouts = [0, 30, 60, 120, 300, 600, 900, 1800, 3600].map((s) => [s, afterText(s)]);
  const chargeLimits = [100, 90, 85, 80, 75, 70, 60, 50].map((p) => [
    p,
    p === 100 ? 'Charge to 100%' : `Stop at ${p}%`,
  ]);
  const rotationSection = d.platform === 'android' ? 'android' : 'linux';
  const rotations = d.platform === 'android' ? [['auto', 'Automatic'], ...ROTATIONS] : ROTATIONS;

  // Whether the panel has what is saved here, in one line above the sections.
  const applyState = h('div', { class: 'apply-state' });
  function renderApplyState() {
    const { configVersion: want, appliedVersion: has } = versions;
    let tone;
    let text;
    if (configErrors) {
      tone = 'error';
      text = `${d.name} refused settings v${has}. The fields it refused are marked below; it keeps the last settings it accepted.`;
    } else if (!d.online) {
      tone = 'warn';
      text =
        want === has
          ? `${d.name} is offline. It has the settings shown here.`
          : `Saved here. ${d.name} is offline and gets them when it’s back.`;
    } else if (want !== has) {
      tone = 'pending';
      text = `Saved. Waiting for ${d.name} to apply them…`;
    } else {
      tone = 'ok';
      text = `${d.name} is using these settings. Changes save as you make them and reach it within seconds.`;
    }
    applyState.className = `apply-state ${tone}`;
    applyState.textContent = text;
  }

  // The list of sections, to jump to one; on a phone it is a row above them.
  const sectionNav = h('nav', { class: 'set-nav', 'aria-label': 'Settings sections' });
  const sectionsBox = h('div', { class: 'set-sections' });

  // Advanced: rarely changed fields and the whole config as JSON.
  const configArea = h('textarea', { id: 'set-json', rows: 18, spellcheck: 'false' });
  let configText = ''; // what this page wrote in it last
  const configMsg = h('p', { class: 'small muted' });
  const advancedRows = h('div', {});
  const advanced = h(
    'details',
    { class: 'card set-section advanced', 'data-heading': 'Advanced' },
    h('summary', {}, h('h2', {}, 'Advanced')),
    advancedRows,
    h(
      'div',
      { class: 'stack json' },
      h('h3', {}, 'Edit as JSON'),
      h(
        'p',
        { class: 'small muted' },
        'All of this panel’s settings. Saving merges what you write into them; null puts a setting back to its default.',
      ),
      configArea,
      h(
        'div',
        { class: 'row' },
        h(
          'button',
          {
            class: 'primary',
            onclick: action(async () => {
              let parsed;
              try {
                parsed = JSON.parse(configArea.value);
              } catch (err) {
                throw new Error(`Not valid JSON: ${err.message}`, { cause: err });
              }
              await api(`/devices/${enc}/config`, { method: 'PATCH', body: parsed });
              await loadConfig({ redraw: true, json: true });
            }, 'Saved'),
          },
          'Save JSON',
        ),
        h('button', { onclick: action(() => loadConfig({ redraw: true, json: true })) }, 'Revert'),
      ),
      configMsg,
    ),
  );

  const removeCard = h(
    'section',
    { class: 'card set-section danger-zone', 'data-heading': 'Remove' },
    h(
      'div',
      { class: 'set-row' },
      h(
        'div',
        { class: 'set-label' },
        h('h2', {}, 'Remove panel'),
        h(
          'div',
          { class: 'small muted' },
          'Disconnects it and forgets it here. The tablet itself isn’t wiped; to use it again, add it again.',
        ),
      ),
      h(
        'div',
        { class: 'set-control' },
        h(
          'button',
          {
            class: 'danger',
            onclick: action(async () => {
              if (
                !confirm(
                  `Remove ${d.name}? It is disconnected and forgotten here. To use it again, add it again.`,
                )
              )
                return;
              await api(`/devices/${enc}`, { method: 'DELETE' });
              navigate('/');
            }),
          },
          'Remove panel…',
        ),
      ),
    ),
  );

  // A field someone is in the middle of changing. Its text would be lost if the settings were
  // drawn again, so that waits until they leave it.
  let changing = null;
  let putOff = false;
  sectionsBox.addEventListener('input', (ev) => (changing = ev.target));
  sectionsBox.addEventListener('change', () => (changing = null));
  sectionsBox.addEventListener('focusout', () => {
    changing = null;
    if (putOff) setTimeout(() => putOff && renderSettings(true));
  });
  function renderSettings(redraw = false) {
    renderApplyState();
    // A refresh from elsewhere waits while someone is using the settings.
    const inUse = sectionsBox.contains(document.activeElement) ? document.activeElement : null;
    if (!redraw && inUse) return;
    putOff = Boolean(changing && sectionsBox.contains(changing));
    if (putOff) return;
    const watching = configAt('detection.cameraId') != null;
    const linuxExec = configAt('linux.execAllowed') === true;
    const sun = configAt('display.sun.follow') === true && Boolean(configAt('location'));
    const roomLight = has('display.light') && configAt('display.light.follow') === true;
    const { darkLux, brightLux } = configAt('display.light') ?? {};
    const roomTaught = darkLux != null && brightLux != null && brightLux > darkLux;
    const sections = [
      section(
        'Page',
        null,
        row(
          'kiosk.url',
          'Start page',
          textControl('kiosk.url', { type: 'url', placeholder: 'https://…' }),
          'What the panel shows: a Homey dashboard, Home Assistant or any web page.',
          { wide: true },
        ),
        row(
          'kiosk.zoom',
          'Zoom',
          selectControl('kiosk.zoom', zooms, { other: (z) => `${Math.round(z * 100)}%` }),
          'Makes the page larger or smaller.',
        ),
        row(
          'kiosk.reloadOnErrorS',
          'Retry a page that failed to load',
          selectControl('kiosk.reloadOnErrorS', retries, { other: afterText }),
        ),
      ),
      section(
        'Screen',
        null,
        row(
          `${rotationSection}.rotation`,
          'Rotation',
          selectControl(`${rotationSection}.rotation`, rotations),
          d.platform === 'android' ? 'Automatic follows how the tablet is held.' : null,
        ),
        row(
          'display.screenTimeoutS',
          'Turn the screen off',
          selectControl('display.screenTimeoutS', timeouts, { other: afterText }),
          'After this long without a touch.',
        ),
        row(
          'display.offMode',
          'When the screen is off',
          selectControl('display.offMode', [
            ['black', 'Black screen'],
            ['off', 'Backlight off'],
          ]),
          'A black screen always wakes on a touch. Backlight off saves more power, but some tablets don’t wake on a touch then.',
        ),
        row(
          'display.wakeOnTouch',
          'A touch turns the screen on',
          switchControl('display.wakeOnTouch', 'A touch turns the screen on'),
        ),
      ),
      section(
        'Brightness',
        null,
        row(
          'display.brightness',
          'Brightness',
          rangeControl('display.brightness', 'Brightness'),
          sun
            ? 'In daylight, at times the schedule doesn’t cover.'
            : 'At times the schedule doesn’t cover.',
        ),
        row(
          'display.sun.follow',
          'Follow the sun',
          followSunControl(),
          !has('display.sun')
            ? 'Update this panel first.'
            : configAt('location')
              ? 'Fades as the sun sets, and back as it rises.'
              : 'Fades as the sun sets, and back as it rises. When you turn it on, you first choose on a map where the panel is.',
        ),
        sun &&
          row(
            'display.sun.darkBrightness',
            'Brightness after dark',
            rangeControl('display.sun.darkBrightness', 'Brightness after dark'),
          ),
        sun &&
          (has('display.light') || d.state?.screen?.lightLux != null) &&
          row(
            'display.light.follow',
            'Adjust to the light in the room',
            switchControl('display.light.follow', 'Adjust to the light in the room', {
              disabled: !has('display.light'),
            }),
            !has('display.light')
              ? 'Update this panel first.'
              : roomLight && !roomTaught
                ? 'Not working yet: teach it this room below.'
                : 'Up to 20% brighter with the lights on and darker with them off, between the two brightnesses above.',
          ),
        sun &&
          roomLight &&
          row('display.light', 'Teach it this room', teachControl(), taught(), { wide: true }),
        has('display.sun') &&
          configAt('location') &&
          row(
            'location',
            'Location',
            locationControl(),
            ['Latitude and longitude; one decimal is enough.', sunTimes()]
              .filter(Boolean)
              .join(' '),
          ),
        row(
          'display.schedule',
          'Brightness by time of day',
          scheduleEditor(),
          [
            `In ${configAt('timezone') ?? 'UTC'} time; a time may cross midnight.`,
            sun && 'Goes before the sun.',
            has('display.sun') && 'Each change fades over 15 minutes.',
          ]
            .filter(Boolean)
            .join(' '),
          { wide: true },
        ),
      ),
      has('camera') &&
        section(
          'People and camera',
          null,
          row(
            'detection.cameraId',
            'Person detection',
            selectControl('detection.cameraId', [
              [null, 'Off'],
              ...cameras.map((c) => [c.id, `With the ${c.name}`]),
            ]),
            'Homey gets a motion sensor for this panel.',
          ),
          row(
            'detection.wakeScreen',
            'Turn the screen on when someone comes',
            switchControl('detection.wakeScreen', 'Turn the screen on when someone comes', {
              disabled: !watching,
            }),
            watching ? null : 'Needs person detection.',
          ),
          ...cameras.map((c) =>
            row(
              `cameras.${c.id}.rotation`,
              cameras.length > 1 ? `${capitalize(c.name)} rotation` : 'Camera rotation',
              selectControl(`cameras.${c.id}.rotation`, ROTATIONS, {
                // A stream keeps the rotation it started with: start the picture again.
                after: () => {
                  c.img.removeAttribute('src');
                  setTimeout(syncMedia, 500);
                },
              }),
            ),
          ),
        ),
      section(
        'Time and updates',
        null,
        row(
          'timezone',
          'Time zone',
          textControl('timezone', { list: 'tz-list' }),
          'For the brightness schedule and the update window.',
        ),
        row(
          'updates.osWindow',
          'Install system updates between',
          h(
            'div',
            { class: 'time-range' },
            timeControl('updates.osWindow.from', 'From'),
            h('span', {}, 'and', timeControl('updates.osWindow.to', 'To')),
          ),
          'The tablet may restart in this window.',
        ),
      ),
      d.platform === 'android' &&
        section(
          'Android tablet',
          null,
          row(
            'android.statusBar',
            'Show the status bar',
            switchControl('android.statusBar', 'Show the status bar'),
            'The bar at the top with the time and notifications.',
          ),
          row(
            'android.maintenancePin',
            'Maintenance PIN',
            pinControl(),
            'With a PIN, someone at the tablet can leave kiosk mode for 5 minutes: tap the top-left corner 7 times, then enter it.',
          ),
          row(
            'android.hiddenPackages',
            'Hidden apps',
            packagesControl(),
            'Apps to hide on the tablet, by package name (such as com.samsung.android.bixby.agent), one per line.',
            { wide: true },
          ),
        ),
      d.platform === 'linux' &&
        section(
          'Linux tablet',
          null,
          row(
            'linux.chargeLimit',
            'Battery charging',
            selectControl('linux.chargeLimit', chargeLimits, { other: (p) => `Stop at ${p}%` }),
            'Stopping short of full is kinder to a battery that is always plugged in. Not all tablets support it.',
          ),
        ),
      d.platform === 'linux' &&
        section(
          'Remote commands',
          'Lets the admin run any command on this tablet through the API (system.exec). Leave it off unless you need it.',
          row(
            'linux.execAllowed',
            'Allow remote commands',
            switchControl('linux.execAllowed', 'Allow remote commands', {
              confirmOn: `Allow remote commands on ${d.name}? The admin can then run any command on it.`,
            }),
          ),
          row(
            'linux.execAsRoot',
            'Run them as root',
            switchControl('linux.execAsRoot', 'Run them as root', {
              disabled: !linuxExec,
              confirmOn: `Run remote commands on ${d.name} as root?`,
            }),
            linuxExec ? null : 'Needs remote commands.',
          ),
        ),
    ].filter(Boolean);
    sectionsBox.replaceChildren(zoneList, ...sections, advanced, removeCard);
    advancedRows.replaceChildren(
      ...[
        row(
          'kiosk.userAgentSuffix',
          'User-agent suffix',
          textControl('kiosk.userAgentSuffix'),
          'Added to the browser’s user agent, so pages can tell a panel apart.',
        ),
        row(
          'telemetryIntervalS',
          'Send status every',
          selectControl('telemetryIntervalS', intervals, { other: fmtDuration }),
          'How often the panel reports its battery, Wi-Fi and the like.',
        ),
        has('camera') &&
          row(
            'video.encoder',
            'Encode live video on',
            selectControl('video.encoder', where),
            'Automatic uses the tablet when it can.',
          ),
        has('camera') &&
          row(
            'detection.where',
            'Run person detection on',
            selectControl('detection.where', where),
            'Automatic uses the tablet when it can.',
          ),
      ].filter(Boolean),
    );
    sectionNav.replaceChildren(
      ...[...sectionsBox.querySelectorAll('.set-section')].map((el) =>
        h(
          'button',
          {
            type: 'button',
            class: `link ${el.querySelector('.refused') ? 'has-error' : ''}`,
            onclick: () => {
              if (el.tagName === 'DETAILS') el.open = true;
              el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            },
          },
          el.dataset.heading,
        ),
      ),
    );
    if (inUse?.id) document.getElementById(inUse.id)?.focus({ preventScroll: true });
  }

  /** `json`: also over what is typed in "Edit as JSON". */
  const loadConfig = async ({ redraw = false, json = false } = {}) => {
    const c = await api(`/devices/${enc}/config`);
    d.config = c.config;
    configErrors = c.applyErrors ?? null;
    versions = { configVersion: c.configVersion, appliedVersion: c.appliedVersion };
    renderSettings(redraw);
    if (json || configArea.value === configText) {
      configText = JSON.stringify(c.config, null, 2);
      configArea.value = configText;
    }
    configMsg.textContent = `Settings version ${c.configVersion}; the panel has v${c.appliedVersion ?? '—'}.`;
    renderState();
  };

  const settingsPane = h(
    'div',
    { class: 'settings-layout' },
    sectionNav,
    h('div', { class: 'set-main' }, applyState, sectionsBox),
  );

  // ------------------------------------------------------------------ activity
  // One timeline: what the panel did (its events) and what was done to it (the audit), newest
  // first and by day. Routine entries (status reports, touches, watching) wait behind a switch.
  let panelEvents = []; // { ts, text, tone, routine }
  let changes = []; // audit entries in the same shape, plus who
  let auditLimit = 50;
  let auditMore = false;
  let filter = 'all';
  let showRoutine = false;
  const pushEvent = (type, data) => {
    const { text, routine } = describeEvent(type, data);
    const ts = data.ts ?? new Date().toISOString();
    panelEvents = [
      {
        ts,
        text,
        routine: !!routine,
        tone: type === 'device.state' ? 'muted' : eventTone(type, data),
      },
      ...panelEvents,
    ].slice(0, 300);
  };
  // What happened before the page opened, as far as the controller remembers.
  for (const e of [...recentEvents].reverse()) pushEvent(e.type, e);

  const FILTERS = [
    ['all', 'All'],
    ['changes', 'Changes'],
    ['panel', 'Panel'],
    ['problems', 'Problems'],
  ];
  const filterBtns = FILTERS.map(([key, text]) =>
    h(
      'button',
      {
        class: 'seg',
        type: 'button',
        onclick: () => {
          filter = key;
          renderTimeline();
        },
      },
      text,
    ),
  );
  const routineSwitch = h(
    'button',
    {
      class: 'switch',
      role: 'switch',
      type: 'button',
      'aria-checked': 'false',
      'aria-labelledby': 'routine-label',
      onclick: () => {
        showRoutine = !showRoutine;
        renderTimeline();
      },
    },
    h('span'),
  );
  const timeline = h('div', { class: 'timeline' });
  const olderBtn = h(
    'button',
    {
      class: 'small',
      type: 'button',
      onclick: action(async () => {
        auditLimit = Math.min(1000, auditLimit * 4);
        await loadAudit();
      }),
    },
    'Show older changes',
  );
  const dayName = (iso) => {
    const day = new Date(iso);
    const today = new Date();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (day.toDateString() === today.toDateString()) return 'Today';
    if (day.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return day.toLocaleDateString(undefined, {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: day.getFullYear() === today.getFullYear() ? undefined : 'numeric',
    });
  };
  function renderTimeline() {
    for (const [i, b] of filterBtns.entries())
      b.setAttribute('aria-pressed', String(FILTERS[i][0] === filter));
    routineSwitch.setAttribute('aria-checked', String(showRoutine));
    const pool =
      filter === 'changes'
        ? changes
        : filter === 'panel'
          ? panelEvents
          : [...panelEvents, ...changes];
    const shown = pool
      .filter((e) => showRoutine || !e.routine)
      .filter((e) => filter !== 'problems' || e.tone === 'error' || e.tone === 'warn')
      .sort((a, b) => b.ts.localeCompare(a.ts));
    const days = [];
    for (const e of shown) {
      const name = dayName(e.ts);
      if (days.at(-1)?.name !== name) days.push({ name, entries: [] });
      days.at(-1).entries.push(e);
    }
    timeline.replaceChildren(
      ...(days.length
        ? days.map((day) =>
            h(
              'section',
              { class: 'day' },
              h('h3', {}, day.name),
              h(
                'ol',
                {},
                ...day.entries.map((e) =>
                  h(
                    'li',
                    {},
                    h(
                      'time',
                      { class: 'muted', datetime: e.ts, title: fmtTime(e.ts) },
                      fmtClock(new Date(e.ts)),
                    ),
                    h('span', { class: `mark ${e.tone}` }),
                    h('span', { class: 'what' }, e.text),
                    h('span', { class: 'who small muted' }, e.who ?? ''),
                  ),
                ),
              ),
            ),
          )
        : [
            h(
              'p',
              { class: 'muted empty' },
              filter === 'problems' ? 'No problems.' : 'Nothing yet.',
            ),
          ]),
    );
    olderBtn.hidden = !auditMore || filter === 'panel' || filter === 'problems';
  }
  const loadAudit = async () => {
    const { entries } = await api(`/audit?deviceId=${enc}&limit=${auditLimit}`);
    auditMore = entries.length >= auditLimit && auditLimit < 1000;
    changes = entries.map((e) => ({
      ts: e.ts,
      text: describeAudit(e),
      who: actorLabel(e.actor),
      routine: LOOKING.has(e.action),
      tone: e.result?.ok === false ? 'error' : 'accent',
    }));
    renderTimeline();
  };

  // The panel's own log, fetched on request; warnings and errors stand out.
  let logLines = [];
  const logView = h('pre', { class: 'log', hidden: true });
  const logCount = h('select', { 'aria-label': 'Lines' });
  for (const n of [200, 500, 1000]) logCount.append(h('option', { value: n }, `Last ${n} lines`));
  const logLevel = (line) =>
    /\b(error|err|fatal|panic)\b/i.test(line)
      ? 'error'
      : /\bwarn(ing)?\b/i.test(line)
        ? 'warn'
        : '';
  const logTools = h(
    'div',
    { class: 'row', hidden: true },
    copyButton(() => logLines.join('\n'), { class: 'small', type: 'button' }),
    h(
      'button',
      {
        class: 'small',
        type: 'button',
        onclick: () => {
          const a = h('a', {
            href: URL.createObjectURL(new Blob([logLines.join('\n')], { type: 'text/plain' })),
            download: `${d.name.replace(/[^\w.-]+/g, '-')}-${new Date().toISOString().slice(0, 16).replace(':', '')}.log`,
          });
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        },
      },
      'Download',
    ),
  );
  const fetchLog = action(async () => {
    const r = await cmd('logs.tail', { lines: Number(logCount.value) });
    logLines = r.lines;
    logView.replaceChildren(
      ...logLines.map((line) => h('span', { class: logLevel(line) }, `${line}\n`)),
    );
    logView.hidden = false;
    logTools.hidden = false;
    logView.scrollTop = logView.scrollHeight;
  });
  const logCard = h(
    'section',
    { class: 'card stack' },
    h(
      'div',
      { class: 'card-head' },
      h('h2', {}, 'Panel log'),
      h('div', { class: 'row' }, logCount, h('button', { onclick: fetchLog }, 'Fetch')),
    ),
    h(
      'p',
      { class: 'small muted' },
      'The Panelkeeper app’s own log on the tablet, for when something doesn’t work as it should.',
    ),
    logView,
    logTools,
  );

  panes.overview = h(
    'div',
    { class: 'overview' },
    h(
      'div',
      { class: 'overview-main' },
      h(
        'section',
        { class: 'card' },
        h(
          'div',
          { class: 'picture-bar' },
          sourceSwitch,
          h('div', { class: 'row' }, touchBtns[0], liveLabel, largeBtn),
        ),
        screenBox,
        showing,
        openForm,
        inputHint,
      ),
      h(
        'section',
        { class: 'card' },
        h(
          'div',
          { class: 'card-head' },
          h('h2', {}, 'Recently'),
          h('a', { class: 'small', href: '#activity' }, 'All activity →'),
        ),
        recentList,
      ),
    ),
    h('div', { class: 'overview-side' }, screenCard, healthCard),
  );
  panes.settings = settingsPane;
  panes.activity = h(
    'div',
    { class: 'stack' },
    h(
      'section',
      { class: 'card' },
      h(
        'div',
        { class: 'activity-bar' },
        h('div', { class: 'segmented', role: 'group', 'aria-label': 'Show' }, ...filterBtns),
        h(
          'div',
          { class: 'row' },
          h('span', { id: 'routine-label', class: 'small muted' }, 'Routine entries'),
          routineSwitch,
        ),
      ),
      timeline,
      h('div', { class: 'timeline-foot' }, olderBtn),
    ),
    logCard,
  );

  onLeave(() => {
    left = true;
    window.removeEventListener('hashchange', onHash);
    document.removeEventListener('visibilitychange', syncMedia);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('click', onDocClick);
    document.documentElement.style.overflow = '';
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    for (const img of pictures) img.removeAttribute('src');
    document.querySelector('.map-dialog')?.close();
  });

  main.replaceChildren(
    h('p', { class: 'crumb' }, h('a', { href: '/' }, '← Panels')),
    header,
    tabBar,
    notices,
    panes.overview,
    panes.settings,
    panes.activity,
  );

  renderState();
  renderRecent();
  showTab(tab);
  reloadAudit();
  api('/artifacts')
    .then((r) => {
      artifacts = r.artifacts;
      renderState();
    })
    .catch(() => {});
  await loadConfig();

  const refresh = debounce(async () => {
    d = { ...(await api(`/devices/${enc}`)), config: d.config };
    renderState();
  }, 200);
  // The time of day moves the schedule's marker and the "ago"s.
  const clock = setInterval(() => document.visibilityState === 'visible' && renderState(), 60_000);
  onLeave(() => clearInterval(clock));
  const onPanelEvent = (type, data) => {
    if (type === 'resync') {
      loadConfig().catch(() => {});
      reloadAudit();
      restartMedia();
      return refresh();
    }
    if (data.deviceId !== id || type === 'device.removed') return;
    // A new connection has none of the old one's streams, also if it was never seen offline.
    if (type === 'device.online') restartMedia();
    pushEvent(type, data);
    if (tab === 'activity') renderTimeline();
    if (type !== 'device.state') {
      if (isRecent({ type, ...data }))
        recentEvents = [{ type, ...data }, ...recentEvents].slice(0, 30);
      renderRecent();
      reloadAudit();
    }
    if (type === 'device.config.applied') loadConfig().catch(() => {});
    refresh();
    if (type !== 'device.state' && tab === 'activity') loadAudit().catch(() => {});
  };
  onLeave(onEvent(onPanelEvent));
}

/** A maintenance PIN as `pbkdf2:<iterations>:<salt>:<hash>`, like controller/scripts/hash-pin.ts. */
async function hashPin(pin) {
  const iterations = 600_000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256,
  );
  const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return `pbkdf2:${iterations}:${b64(salt)}:${b64(bits)}`;
}

// --------------------------------------------------------------------------- enroll

/**
 * The tablet tool's command for a job (docs/03-controller.md Decision 41), with what to know before
 * running it. The code in it is made now, works once and for a day.
 */
async function toolCommand(body) {
  const { command, expiresAt } = await api('/tool-codes', { method: 'POST', body });
  return h(
    'div',
    { class: 'stack' },
    h(
      'p',
      {},
      'Run this in a terminal on a computer with ',
      docLink('docs/getting-started.md#docker-on-your-computer', 'Docker'),
      ', in a folder you keep:',
    ),
    h('pre', { class: 'command' }, command),
    h('div', {}, copyButton(command)),
    h(
      'p',
      { class: 'small muted' },
      `Your keys go in the folder panelkeeper-keys there. Back it up, and run every later command in the same folder: without the keys you can’t update your tablets. This command works once, until ${fmtTime(expiresAt)}.`,
    ),
  );
}

async function enrollPage({ main, onLeave }) {
  document.title = 'Add a panel · Panelkeeper';
  let [info, { devices: known }] = await Promise.all([api('/info'), api('/devices')]);
  const knownIds = new Set(known.map((d) => d.id));
  const platform = h(
    'select',
    { name: 'platform' },
    h('option', { value: 'android' }, 'Android tablet'),
    h('option', { value: 'linux' }, 'Linux tablet'),
  );
  // Nothing here is a login: keep password managers from offering one. The Wi-Fi password is a masked
  // text field because any type="password" field makes them treat the page as a login form.
  const noAutofill = {
    autocomplete: 'off',
    'data-1p-ignore': true,
    'data-bwignore': true,
    'data-lpignore': 'true',
  };
  const label = h('input', {
    ...noAutofill,
    name: 'label',
    required: true,
    maxlength: 64,
    placeholder: 'e.g. Kitchen',
  });
  // Under "More options", where the browser can't say what is wrong while that is closed.
  const oninvalid = (ev) => (ev.target.closest('details').open = true);
  const ttl = h('input', {
    type: 'number',
    min: 1,
    max: 720,
    value: 24,
    required: true,
    oninvalid,
  });
  const uses = h('input', {
    type: 'number',
    min: 1,
    max: 100,
    value: 1,
    required: true,
    oninvalid,
  });
  const ssid = h('input', { ...noAutofill });
  const password = h('input', {
    ...noAutofill,
    class: 'masked',
    spellcheck: 'false',
    autocapitalize: 'off',
  });
  // The QR code makes the tablet download the app from here, so it needs an uploaded one.
  const appCommand = h('div', {});
  const needsApp = h(
    'div',
    { class: 'notice stack' },
    h(
      'p',
      { style: 'margin:0' },
      h('strong', {}, 'First, once: the Android app. '),
      'New tablets download it from here while they set up. One command signs it with a key of your own and uploads it.',
    ),
    appCommand,
    h(
      'button',
      {
        type: 'button',
        class: 'primary',
        style: 'justify-self:start',
        onclick: action(async (ev) => {
          const button = ev.currentTarget;
          appCommand.replaceChildren(
            await toolCommand({ job: 'software', platforms: ['android'] }),
            h('p', { class: 'small muted' }, 'This page goes on by itself when the app is here.'),
          );
          button.hidden = true;
        }),
      },
      'Show the command',
    ),
    h(
      'p',
      { class: 'small muted', style: 'margin:0' },
      'Built it yourself? Upload it on ',
      h('a', { href: '/updates' }, 'Updates'),
      '.',
    ),
  );
  const appTimer = setInterval(async () => {
    if (needsApp.hidden || document.hidden) return;
    const now = await api('/info').catch(() => info);
    if (!now.androidSignatureChecksum) return;
    info = now;
    syncPlatform();
    toast('The Android app is here');
  }, 3000);
  onLeave(() => clearInterval(appTimer));
  const wifi = h(
    'fieldset',
    { class: 'wifi' },
    h('legend', {}, 'Wi-Fi for the tablet'),
    h('label', {}, h('span', {}, 'Network name'), ssid),
    h('label', {}, h('span', {}, 'Password'), password),
    h(
      'span',
      { class: 'small muted' },
      'Only put in the QR code; Panelkeeper doesn’t store it. Leave empty for a wired tablet.',
    ),
  );
  const linuxWifi = h(
    'p',
    { class: 'small muted' },
    'The command in the next step asks for the tablet’s Wi-Fi.',
  );
  const syncPlatform = () => {
    const android = platform.value === 'android';
    wifi.hidden = !android;
    linuxWifi.hidden = android;
    needsApp.hidden = !android || Boolean(info.androidSignatureChecksum);
    details.hidden = !needsApp.hidden;
    label.disabled = details.hidden;
    submit.textContent = android ? 'Create setup code' : 'Show the command';
  };
  const result = h('div', { class: 'stack' });
  const tokens = h('tbody');
  const showOld = h('input', { type: 'checkbox' });
  const oldCount = h('span');
  let shownTokenId = null; // the setup code whose values the result panel shows
  const progress = h('p', { class: 'notice', role: 'status' }); // how far its tablet is

  const loadTokens = async () => {
    const { tokens: list } = await api('/enrollment-tokens');
    const old = list.filter((t) => !t.active);
    oldCount.textContent = `Show used and expired (${old.length})`;
    showOld.parentElement.hidden = old.length === 0;
    const current = list.find((t) => t.id === shownTokenId);
    const words = current ? setupProgress(current, info.publicUrl) : '';
    // Only when it changes, or a screen reader would say it every time.
    if (progress.textContent !== words) progress.textContent = words;
    progress.hidden = !words;
    const shown = showOld.checked ? list.slice(0, 30) : list.filter((t) => t.active);
    tokens.replaceChildren(
      ...rowsOr(
        shown.map((t) =>
          h(
            'tr',
            {},
            h('td', {}, t.label),
            h('td', {}, platformName(t.platform)),
            h('td', {}, `${t.useCount} of ${t.maxUses}`),
            h(
              'td',
              { class: t.active ? 'ok' : 'muted' },
              t.active
                ? `Works until ${fmtShort(t.expiresAt)}`
                : t.useCount >= t.maxUses
                  ? 'Used'
                  : 'Expired',
            ),
            h(
              'td',
              {},
              h(
                'button',
                {
                  class: t.active ? 'danger small' : 'small',
                  onclick: action(async () => {
                    if (
                      t.active &&
                      !confirm(
                        `Cancel the setup code for “${t.label}”? A tablet that hasn’t used it yet can no longer be added with it.`,
                      )
                    )
                      return;
                    await api(`/enrollment-tokens/${encodeURIComponent(t.id)}`, {
                      method: 'DELETE',
                    });
                    if (t.id === shownTokenId) result.replaceChildren();
                    await loadTokens();
                  }),
                },
                t.active ? 'Cancel' : 'Remove',
              ),
            ),
          ),
        ),
        5,
        'No setup codes waiting to be used.',
      ),
    );
  };
  showOld.addEventListener('change', () => loadTokens().catch((err) => toast(err.message, true)));

  const details = h('div', { class: 'fields' });
  const submit = h('button', { class: 'primary', type: 'submit' });
  const form = h(
    'form',
    {
      class: 'fields card',
      onsubmit: action(async (ev) => {
        ev.preventDefault();
        const body = {
          label: label.value,
          platform: platform.value,
          ttlHours: Number(ttl.value),
          maxUses: Number(uses.value),
        };
        if (platform.value === 'linux') {
          await showStick(body);
          return;
        }
        if (ssid.value) body.wifi = { ssid: ssid.value, password: password.value || undefined };
        const r = await api('/enrollment-tokens', { method: 'POST', body });
        password.value = '';
        showResult(r, body);
        shownTokenId = r.id;
        await loadTokens();
      }),
    },
    h('label', {}, h('span', {}, 'Type of tablet'), platform),
    needsApp,
    details,
  );
  details.append(
    h(
      'label',
      {},
      h('span', {}, 'Panel name'),
      label,
      h('span', { class: 'small muted hint' }, 'Shown here and in Homey. You can rename it later.'),
    ),
    wifi,
    linuxWifi,
    h(
      'details',
      {},
      h('summary', {}, 'More options'),
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'grow' }, h('span', {}, 'Code works for (hours)'), ttl),
        h('label', { class: 'grow' }, h('span', {}, 'Tablets that may use it'), uses),
      ),
      h(
        'p',
        { class: 'small muted' },
        'More than one sets up several tablets with the same code; rename them afterwards.',
      ),
    ),
    h('div', {}, submit),
  );
  platform.addEventListener('change', syncPlatform);
  syncPlatform();

  /** Numbered steps; each item may be a string or a list of nodes. */
  const steps = (...items) => h('ol', { class: 'steps' }, ...items.map((i) => h('li', {}, i)));
  const show = (...parts) => {
    result.replaceChildren(h('div', { class: 'card stack' }, ...parts));
    result.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  /** A Linux tablet: the command that builds its USB stick, and what to do with it. */
  async function showStick(body) {
    const { label, ttlHours, maxUses } = body;
    const command = await toolCommand({ job: 'stick', label, ttlHours, maxUses });
    const byHand = h('div', { class: 'stack' });
    show(
      h('h2', {}, `Set up “${label}”`),
      command,
      h(
        'p',
        {},
        'It asks for the tablet’s Wi-Fi, downloads Ubuntu (about 3 GB) and makes ',
        h('code', {}, 'panelkeeper-installer.iso'),
        '. Then:',
      ),
      steps(
        [
          'Write that file to a USB stick of 4 GB or more, with ',
          h(
            'a',
            { href: 'https://etcher.balena.io/', target: '_blank', rel: 'noopener' },
            'balenaEtcher',
          ),
          '.',
        ],
        [
          'Start the tablet from the stick (',
          docLink('installer-linux/README.md#start-the-tablet-from-the-stick', 'how'),
          '), and hold a finger on the screen to confirm that it may ',
          h('strong', {}, 'erase the tablet’s disk'),
          '. It powers off when it is done, after 10 to 20 minutes.',
        ],
        'Take the stick out and turn the tablet on. It shows up on the Panels page.',
      ),
      h(
        'details',
        {},
        h('summary', {}, 'Building the installer from a checkout instead?'),
        byHand,
        h(
          'button',
          {
            class: 'small',
            onclick: action(async (ev) => {
              const button = ev.currentTarget;
              const r = await api('/enrollment-tokens', { method: 'POST', body });
              const env = Object.entries(r.linux)
                // Quoted: build.sh ends an unquoted value at " #".
                .map(([k, v]) => `${k}="${v}"`)
                .join('\n');
              byHand.replaceChildren(
                h(
                  'p',
                  {},
                  'Put these values in the Linux installer’s ',
                  h('code', {}, '.env'),
                  ' (',
                  docLink('installer-linux/README.md#from-a-checkout', 'how'),
                  '). They are shown only now, and work until ',
                  `${fmtTime(r.expiresAt)}.`,
                ),
                h('pre', {}, env),
                h('div', {}, copyButton(env)),
              );
              button.hidden = true;
              shownTokenId = r.id;
              await loadTokens();
            }),
          },
          'Show the values for .env',
        ),
      ),
    );
  }

  function showResult(r, body) {
    const parts = [
      h('h2', {}, `Set up “${body.label}”`),
      h(
        'p',
        { class: 'small muted' },
        `This code works until ${fmtTime(r.expiresAt)}${body.maxUses > 1 ? ` for ${body.maxUses} tablets` : ''}. It is shown only now.`,
      ),
    ];
    if (r.androidQr) {
      const img = h('img', {
        class: 'qr',
        alt: 'Setup QR code',
        src: `data:image/png;base64,${r.androidQr.png}`,
      });
      img.addEventListener('click', () => img.classList.toggle('full'));
      parts.push(
        ...r.androidQr.warnings.map((w) => h('p', { class: 'notice warn' }, w)),
        steps(
          'Factory reset the tablet, or start with a new one.',
          'On its first welcome screen, tap the same spot six times.',
          'Scan this code with the tablet. Click the code to show it full screen.',
          'Wait while the tablet installs Panelkeeper. It shows up on the Panels page.',
        ),
        progress,
        img,
        h(
          'details',
          {},
          h('summary', {}, 'Setting it up over USB instead?'),
          h(
            'p',
            { class: 'small muted' },
            'For a tablet that Android won’t set up with the QR code. ',
            docLink('agent-android/README.md#set-a-tablet-up-over-usb', 'Prepare the tablet'),
            ', ',
            h(
              'a',
              { href: '/agent/android/provision.apk', download: 'provision.apk' },
              'download the app',
            ),
            ' to a computer with adb, and run these there, in the folder with the app:',
          ),
          h('pre', {}, usbCommands(info.publicUrl, r.token, body.label)),
          h('div', {}, copyButton(usbCommands(info.publicUrl, r.token, body.label))),
          h('p', { class: 'small muted' }, 'Only the code, for the debug app:'),
          h('pre', {}, r.token),
          h('div', {}, copyButton(r.token)),
        ),
      );
    }
    show(...parts);
  }

  // A tablet that connects for the first time while this page is open: offer to open it.
  const onNewPanel = async (type, data) => {
    if (type !== 'device.online' || knownIds.has(data.deviceId)) return;
    knownIds.add(data.deviceId);
    const d = await api(`/devices/${encodeURIComponent(data.deviceId)}`).catch(() => null);
    if (!d) return;
    result.prepend(
      h(
        'p',
        { class: 'notice ok' },
        `“${d.name}” is connected. `,
        h('a', { href: `/devices/${encodeURIComponent(d.id)}#settings` }, 'Choose what it shows'),
        '.',
      ),
    );
    await loadTokens().catch(() => {});
  };
  onLeave(onEvent(onNewPanel));
  // The tablet tool makes its setup code while this page is open.
  const tokenTimer = setInterval(() => document.hidden || loadTokens().catch(() => {}), 10_000);
  onLeave(() => clearInterval(tokenTimer));

  main.replaceChildren(
    h('p', { class: 'crumb' }, h('a', { href: '/' }, '← Panels')),
    h('h1', {}, 'Add a panel'),
    h(
      'div',
      { class: 'cols' },
      h('div', { class: 'stack' }, form, result),
      h(
        'div',
        { class: 'card stack' },
        h('h2', {}, 'Setup codes'),
        table(['Panel', 'Type', 'Used', 'Status', ''], tokens),
        h('label', { class: 'check small' }, showOld, ' ', oldCount),
      ),
    ),
  );
  await loadTokens();
}

/**
 * How far the tablet with this QR code is, in words, or '' once the code is used up. Android says
 * nothing while it can't fetch the app, and gives up after 10 to 15 minutes (docs/03 Decision 44).
 */
function setupProgress(token, publicUrl) {
  if (token.useCount >= token.maxUses) return '';
  // Of a tablet that is set up already, when the code is for several.
  const old = token.usedAt && token.usedAt > (token.appDownload?.at ?? '');
  const download = old ? null : token.appDownload;
  const at = download && fmtClock(new Date(download.at));
  switch (download?.status) {
    case 'running':
      return `The tablet is downloading the app, since ${at}.`;
    case 'done':
      return `The tablet downloaded the app at ${at}, and installs it now. If it isn’t online in 5 minutes, look at what it says. If Android couldn’t finish, factory reset the tablet and scan this code again, or set it up over USB, below.`;
    case 'broken':
      return `The download broke off at ${at}. Android tries again by itself. If it keeps breaking off, put the tablet closer to the Wi-Fi, or set it up over USB, below.`;
    default:
      return `No tablet has asked for the app yet. Still so a few minutes after scanning? With Android 17, set the tablet up over USB instead, below. Any other can’t reach ${publicUrl}: open that address on a phone on the same Wi-Fi, and fix what stops it from opening there without a warning. Then factory reset the tablet and scan this code again.`;
  }
}

/** What sets a tablet up over USB with the app that the QR code would have fetched. */
function usbCommands(publicUrl, token, name) {
  // The name passes two shells, the computer's and the tablet's.
  const plain = name.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'tablet';
  return [
    'adb install provision.apk',
    'adb shell dpm set-device-owner com.thomassidor.panelkeeper/.admin.AdminReceiver',
    `adb shell "am start -n com.thomassidor.panelkeeper/.SetupActivity --es controllerUrl '${publicUrl}' --es enrollmentToken '${token}' --es name '${plain}'"`,
  ].join('\n');
}
// End of setting up a tablet.

// --------------------------------------------------------------------------- updates

async function updatesPage({ main, onLeave }) {
  document.title = 'Updates · Panelkeeper';
  let devices = [];
  let artifacts = [];
  const file = h('input', { type: 'file', accept: '.pkupdate', 'aria-label': 'Update file' });
  const uploadStatus = h('p', { class: 'small muted' });
  const info = await api('/info');
  const toolBox = h('div', {});
  let uploadTimer;
  const getSoftware = h(
    'button',
    {
      class: 'primary',
      style: 'justify-self:start',
      onclick: action(async () => {
        const mine = ['android', 'linux'].filter((p) => devices.some((d) => d.platform === p));
        const platforms = mine.length ? mine : ['android', 'linux'];
        toolBox.replaceChildren(await toolCommand({ job: 'software', platforms }));
        getSoftware.hidden = true;
        // It shows up below when the command has uploaded it.
        uploadTimer ??= setInterval(() => document.hidden || loadArtifacts().catch(() => {}), 5000);
      }),
    },
    'Show the command',
  );
  onLeave(() => clearInterval(uploadTimer));
  const updates = h('tbody');
  const installs = h('tbody');
  // Which panels to install an update on: a dialog over the page.
  const chooser = h('dialog', { class: 'modal', 'aria-labelledby': 'chooser-title' });
  chooser.addEventListener('click', (ev) => ev.target === chooser && chooser.close());
  const outdated = h('div', { class: 'stack outdated' });

  /** "2 of 3", the panels of an update's platform that run its version. */
  const onIt = (a) => {
    const all = devices.filter((d) => d.platform === a.platform);
    return all.length
      ? `${all.filter((d) => d.agentVersion === a.version).length} of ${all.length}`
      : '—';
  };

  /** A line for each platform whose panels don't all run its newest upload. */
  const drawOutdated = () => {
    const lines = ['android', 'linux'].flatMap((platform) => {
      const newest = newestFor(artifacts, platform);
      if (!newest) return [];
      const behind = devices.filter(
        (d) => d.platform === platform && d.agentVersion !== newest.version,
      );
      if (!behind.length) return [];
      return [
        h(
          'div',
          { class: 'notice warn row' },
          h(
            'span',
            { class: 'grow' },
            `${behind.length === 1 ? `${behind[0].name} doesn’t` : `${behind.length} ${platformName(platform)} panels don’t`} run the newest ${platformName(platform)} update, `,
            h('span', { class: 'mono' }, newest.version),
            '.',
          ),
          h('button', { class: 'small', onclick: action(() => choose(newest)) }, 'Install…'),
        ),
      ];
    });
    outdated.replaceChildren(...lines);
  };

  const drawArtifacts = () => {
    drawOutdated();
    const rows = artifacts.map((a) =>
      h(
        'tr',
        {},
        h('td', { class: 'wrap mono' }, a.version),
        h('td', {}, platformName(a.platform)),
        h('td', { class: 'nowrap' }, onIt(a)),
        h('td', { class: 'nowrap' }, fmtSize(a.size)),
        h('td', { class: 'nowrap' }, fmtShort(a.uploadedAt)),
        h(
          'td',
          { class: 'nowrap' },
          h('button', { class: 'small', onclick: action(() => choose(a)) }, 'Install…'),
          ' ',
          h(
            'button',
            {
              class: 'danger small',
              onclick: action(async () => {
                if (!confirm(`Delete the update ${a.version}? Panels that run it keep it.`)) return;
                await api(`/artifacts/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
                await loadArtifacts();
              }),
            },
            'Delete',
          ),
        ),
      ),
    );
    updates.replaceChildren(...rowsOr(rows, 6, 'No updates uploaded yet.'));
  };
  const loadArtifacts = async () => {
    ({ artifacts } = await api('/artifacts'));
    drawArtifacts();
  };

  const statusCell = (d) => {
    const text = {
      pending: 'Waiting for the panel to come online',
      sent: 'Installing…',
      done: 'Installed',
      failed: `Failed: ${d.error ?? 'unknown reason'}`,
      cancelled: 'Cancelled',
    }[d.status];
    const cls = { done: 'ok', failed: 'error', cancelled: 'muted' }[d.status] ?? '';
    return h('td', { class: `wrap ${cls}` }, text ?? d.status);
  };

  const loadInstalls = async () => {
    const [list, found] = await Promise.all([api('/deployments'), api('/devices')]);
    devices = found.devices;
    drawArtifacts();
    const rows = list.deployments.slice(0, 30).map((d) =>
      h(
        'tr',
        {},
        h('td', {}, devices.find((x) => x.id === d.deviceId)?.name ?? d.deviceId),
        h('td', { class: 'wrap mono' }, d.version),
        statusCell(d),
        h('td', { class: 'nowrap' }, fmtShort(d.finishedAt ?? d.createdAt)),
        h(
          'td',
          {},
          d.status === 'pending'
            ? h(
                'button',
                {
                  class: 'small',
                  onclick: action(async () => {
                    await api(`/deployments/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
                    await loadInstalls();
                  }),
                },
                'Cancel',
              )
            : '',
        ),
      ),
    );
    installs.replaceChildren(...rowsOr(rows, 5, 'Nothing installed yet.'));
  };

  /** Asks which panels to install an update on. */
  async function choose(a) {
    await loadInstalls(); // fresh device list
    if (!chooser.isConnected) return; // someone went to another page during the upload
    const boxes = devices
      .filter((d) => d.platform === a.platform)
      .map((d) => {
        const box = h('input', { type: 'checkbox', value: d.id });
        // Unticked when there is nothing to do; ticking it anyway is harmless.
        box.checked = d.agentVersion !== a.version;
        return { box, d };
      });
    const close = () => chooser.close();
    chooser.replaceChildren(
      h(
        'div',
        { class: 'stack' },
        h('h2', { id: 'chooser-title' }, `Install ${a.version} on…`),
        ...(boxes.length
          ? boxes.map(({ box, d }) =>
              h(
                'label',
                { class: 'check' },
                box,
                ` ${d.name} `,
                h(
                  'span',
                  { class: 'small muted' },
                  `runs ${d.agentVersion ?? 'an unknown version'}${d.online ? '' : ', offline'}`,
                ),
              ),
            )
          : [h('p', { class: 'muted' }, `There are no ${platformName(a.platform)} panels yet.`)]),
        h(
          'p',
          { class: 'small muted' },
          a.platform === 'android'
            ? 'The screen goes blank for a few seconds. An Android panel can’t go back to an older version, so try a new one on a single panel first. Panels that are offline update when they come back.'
            : 'The screen goes blank for a few seconds. A panel that can’t connect with the new version within 60 seconds goes back to the old one by itself. Panels that are offline update when they come back.',
        ),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'primary',
              disabled: boxes.length === 0,
              onclick: action(async () => {
                const deviceIds = boxes.filter((b) => b.box.checked).map((b) => b.d.id);
                if (!deviceIds.length) throw new Error('Choose at least one panel.');
                await api('/deployments', {
                  method: 'POST',
                  body: { artifactId: a.id, deviceIds },
                });
                close();
                await loadInstalls();
              }),
            },
            'Install',
          ),
          h('button', { onclick: close }, 'Cancel'),
        ),
      ),
    );
    if (!chooser.open) chooser.showModal();
  }

  // Choosing a file uploads it: there is nothing else to fill in.
  file.addEventListener(
    'change',
    action(async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      uploadStatus.textContent = `Uploading ${fmtSize(chosen.size)}…`;
      file.disabled = true;
      try {
        const a = await api('/artifacts', { method: 'POST', file: chosen });
        await loadArtifacts();
        await choose(a);
      } finally {
        file.value = '';
        file.disabled = false;
        uploadStatus.textContent = '';
      }
    }),
  );

  main.replaceChildren(
    h('h1', {}, 'Updates'),
    outdated,
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'card stack' },
        h('h2', {}, 'Get the tablet software'),
        h(
          'p',
          { class: 'small muted' },
          `One command signs the tablets’ software of this version (${info.version}) with your keys and uploads it. Then install it on your panels below.`,
        ),
        toolBox,
        getSoftware,
      ),
      h(
        'div',
        { class: 'card stack' },
        h('h2', {}, 'Or upload an update you built'),
        h(
          'p',
          { class: 'small muted' },
          'Choose a .pkupdate file made by ',
          h('code', {}, 'pnpm release:linux'),
          ' or ',
          h('code', {}, 'pnpm release:android'),
          '. Only updates signed with your key are accepted. The newest Android update is also the app new Android tablets install while they set up.',
        ),
        file,
        uploadStatus,
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', {}, 'Uploaded updates'),
        table(['Version', 'For', 'Panels on it', 'Size', 'Uploaded', ''], updates),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', {}, 'Recent installs'),
        table(['Panel', 'Version', 'Status', 'When', ''], installs),
      ),
    ),
    chooser,
  );
  await Promise.all([loadArtifacts(), loadInstalls()]);
  const refresh = debounce(() => loadInstalls().catch(() => {}), 200);
  onLeave(
    onEvent(
      (type) =>
        (type === 'deployment' || type === 'resync' || type === 'device.online') && refresh(),
    ),
  );
}

// --------------------------------------------------------------------------- settings

async function settingsPage({ main }) {
  document.title = 'Settings · Panelkeeper';
  const info = await api('/info');
  clock = info.clock;
  const tokens = h('tbody');
  const created = h('div', { class: 'stack' });
  const showRevoked = h('input', { type: 'checkbox' });
  const revokedCount = h('span');
  const name = h('input', {
    placeholder: 'e.g. Homey',
    required: true,
    maxlength: 64,
  });

  const clockSelect = h(
    'select',
    { id: 'set-clock' },
    h('option', { value: 'auto' }, 'Automatic, as your browser'),
    h('option', { value: '12h' }, '12-hour (10:30 pm)'),
    h('option', { value: '24h' }, '24-hour (22:30)'),
  );
  clockSelect.value = info.clock;
  clockSelect.addEventListener('change', async () => {
    try {
      ({ clock } = await api('/settings', { method: 'PATCH', body: { clock: clockSelect.value } }));
      await load();
      toast('Saved');
    } catch (err) {
      clockSelect.value = clock;
      toast(err.message, true);
    }
  });

  const load = async () => {
    const { tokens: list } = await api('/api-tokens');
    const revoked = list.filter((t) => t.revokedAt);
    revokedCount.textContent = `Show revoked (${revoked.length})`;
    showRevoked.parentElement.hidden = revoked.length === 0;
    tokens.replaceChildren(
      ...rowsOr(
        list
          .filter((t) => showRevoked.checked || !t.revokedAt)
          .map((t) =>
            h(
              'tr',
              {},
              h('td', {}, t.name),
              h('td', { class: 'nowrap' }, fmtShort(t.createdAt)),
              h('td', {}, t.revokedAt ? 'Revoked' : ago(t.lastUsedAt)),
              h(
                'td',
                {},
                t.revokedAt
                  ? ''
                  : h(
                      'button',
                      {
                        class: 'danger small',
                        onclick: action(async () => {
                          if (
                            !confirm(
                              `Revoke the token “${t.name}”? Whatever uses it stops working.`,
                            )
                          )
                            return;
                          await api(`/api-tokens/${encodeURIComponent(t.id)}`, {
                            method: 'DELETE',
                          });
                          await load();
                        }),
                      },
                      'Revoke',
                    ),
              ),
            ),
          ),
        4,
        'No tokens yet.',
      ),
    );
  };
  showRevoked.addEventListener('change', () => load().catch((err) => toast(err.message, true)));

  const secret = (autocomplete, attrs = {}) =>
    h('input', { type: 'password', autocomplete, required: true, ...attrs });
  const current = secret('current-password');
  const fresh = secret('new-password', { minlength: 10 });
  const again = secret('new-password');
  const passwordCard = h(
    'form',
    {
      class: 'card fields',
      onsubmit: action(async (ev) => {
        ev.preventDefault();
        if (fresh.value !== again.value) throw new Error('The two new passwords differ.');
        await api('/admin-password', {
          method: 'POST',
          body: { current: current.value, password: fresh.value },
        });
        for (const input of [current, fresh, again]) input.value = '';
      }, 'Password changed'),
    },
    h('h2', {}, 'Admin password'),
    ...(info.passwordInSettings
      ? [
          h(
            'p',
            { class: 'small muted' },
            'It is set with PK_ADMIN_PASSWORD_HASH in the controller’s settings. Remove that line to choose it in the browser instead.',
          ),
        ]
      : [
          h('label', {}, h('span', {}, 'Current password'), current),
          h('label', {}, h('span', {}, 'New password (at least 10 characters)'), fresh),
          h('label', {}, h('span', {}, 'The new password again'), again),
          h('p', { class: 'small muted' }, 'Every other browser is logged out.'),
          h('div', {}, h('button', { class: 'primary', type: 'submit' }, 'Change password')),
        ]),
  );

  const fact = (label, value, { mono = false, hint } = {}) => [
    h('dt', {}, label),
    h(
      'dd',
      {},
      h('span', { class: mono ? 'mono' : '' }, value),
      hint && h('span', { class: 'small muted' }, ` · ${hint}`),
    ),
  ];

  main.replaceChildren(
    h('h1', {}, 'Settings'),
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'card' },
        h('h2', {}, 'General'),
        h(
          'div',
          { class: 'set-row' },
          h(
            'div',
            { class: 'set-label' },
            h('label', { for: 'set-clock' }, 'Clock'),
            h(
              'div',
              { class: 'small muted' },
              'How these pages write times, on every phone and computer. What the panels show follows the dashboard’s own settings.',
            ),
          ),
          h('div', { class: 'set-control' }, clockSelect),
        ),
      ),
      h(
        'div',
        { class: 'card stack' },
        h('h2', {}, 'Homey and other apps'),
        h(
          'p',
          {},
          'To connect Homey, create a token here. Then enter it in the Panelkeeper app’s settings on Homey, with this address:',
        ),
        h(
          'div',
          { class: 'row' },
          h('code', { class: 'copyable' }, info.publicUrl),
          copyButton(info.publicUrl, { class: 'small' }),
        ),
        h(
          'form',
          {
            class: 'row',
            onsubmit: action(async (ev) => {
              ev.preventDefault();
              const r = await api('/api-tokens', { method: 'POST', body: { name: name.value } });
              name.value = '';
              created.replaceChildren(
                h('p', { class: 'notice ok' }, 'Copy this token now; it isn’t shown again.'),
                h('pre', {}, r.token),
                h('div', {}, copyButton(r.token, { class: 'small' })),
              );
              await load();
            }),
          },
          h('label', { class: 'grow' }, h('span', {}, 'Token name'), name),
          h(
            'button',
            { class: 'primary', type: 'submit', style: 'align-self: end' },
            'Create token',
          ),
        ),
        created,
        table(['Name', 'Created', 'Last used', ''], tokens),
        h('label', { class: 'check small' }, showRevoked, ' ', revokedCount),
        h(
          'p',
          { class: 'small muted' },
          'Scripts send a token as ',
          h('code', {}, 'Authorization: Bearer <token>'),
          '.',
        ),
      ),
      passwordCard,
      h(
        'div',
        { class: 'card' },
        h('h2', {}, 'About this controller'),
        h(
          'dl',
          { class: 'kv small' },
          fact('Version', info.version, { mono: true }),
          fact('Address', info.publicUrl, { mono: true }),
          fact('Address for tablets', info.wsUrl, { mono: true }),
          fact('Time zone for new panels', info.defaultTimezone),
          fact(
            'Location for new panels',
            locationText(info.defaultLocation) || 'Not set (PK_LOCATION)',
          ),
          fact(
            'Updates must be signed by',
            info.artifactPublicKey ?? 'No key yet: the first tablet command sets it',
            { mono: Boolean(info.artifactPublicKey) },
          ),
          fact(
            'Android app signature',
            info.androidSignatureChecksum || 'Not yet: Add a panel makes the Android app',
            { mono: Boolean(info.androidSignatureChecksum) },
          ),
          fact('Protocol version', String(info.protocol)),
        ),
        h(
          'p',
          { class: 'small muted' },
          'To change these, edit the controller’s settings file (.env or controller.env) and run docker compose up -d.',
        ),
      ),
    ),
  );
  await load();
}

// --------------------------------------------------------------------------- router

/** The page in front: what to stop when it is left. */
let visit = { leave: [] };
let routedPath = null;
/**
 * Draws the page the address names. `scroll` is where it opens; without it (the first page) that is
 * up to the browser. Until the page is drawn, the one before stays as it was.
 */
async function route(scroll) {
  for (const stop of visit.leave.splice(0)) stop();
  // Pages wait for the controller before they draw. One that was left meanwhile draws nothing any
  // more, and stops what it starts after that at once.
  const mine = (visit = { leave: [] });
  const page = {
    main: {
      replaceChildren: (...nodes) => {
        if (visit !== mine) return;
        main.replaceChildren(...nodes);
        if (scroll !== undefined) window.scrollTo(0, scroll);
      },
    },
    setTitle: (text) => visit === mine && (document.title = `${text} · Panelkeeper`),
    onLeave: (stop) => (visit === mine ? void mine.leave.push(stop) : stop()),
  };
  const path = location.pathname;
  routedPath = path;
  for (const a of document.querySelectorAll('header nav a')) {
    const href = a.getAttribute('href');
    a.classList.toggle(
      'active',
      href === '/'
        ? path === '/' || path === '/enroll' || path.startsWith('/devices/')
        : path.startsWith(href),
    );
  }
  try {
    const m = /^\/devices\/([^/]+)$/.exec(path);
    if (m) await devicePage(decodeURIComponent(m[1]), page);
    else if (path === '/enroll') await enrollPage(page);
    else if (path === '/updates') await updatesPage(page);
    else if (path === '/settings') await settingsPage(page);
    else await devicesPage(page);
    // Only now is a page as long as it was: the list of panels is drawn empty first.
    if (scroll && visit === mine) window.scrollTo(0, scroll);
  } catch (err) {
    if (visit !== mine) return;
    for (const stop of mine.leave.splice(0)) stop();
    main.replaceChildren(h('p', { class: 'error' }, err.message));
  }
}

function navigate(path) {
  // For the way back. The browser would scroll before the page is drawn, when it is still too short.
  history.replaceState({ scroll: window.scrollY }, '');
  history.pushState(null, '', path);
  void route(0);
}

document.addEventListener('click', (ev) => {
  const a = ev.target instanceof Element ? ev.target.closest('a[href^="/"]') : null;
  if (!a || a.target || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button !== 0) return;
  ev.preventDefault();
  navigate(a.getAttribute('href'));
});
// A change of the hash alone (a panel's tabs) is the page's own business.
window.addEventListener(
  'popstate',
  (ev) => location.pathname !== routedPath && void route(ev.state?.scroll ?? 0),
);
// Pages write times, so the clock comes first; without it they can still be shown.
api('/info')
  .then((info) => (clock = info.clock))
  .catch(() => {})
  .then(() => route());
