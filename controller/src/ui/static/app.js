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

async function api(path, { method = 'GET', body, file } = {}) {
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers: file
      ? { 'content-type': 'application/octet-stream' }
      : body === undefined
        ? {}
        : { 'content-type': 'application/json' },
    body: file ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  if (res.status === 401) {
    location.href = '/login';
    throw new Error('logged out');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      data.error ? `${data.error.code}: ${data.error.message}` : `HTTP ${res.status}`,
    );
  return data;
}

function toast(text, isError = false) {
  const t = h(
    'div',
    { class: `toast ${isError ? 'error' : ''}`, role: isError ? 'alert' : 'status' },
    text,
  );
  document.body.append(t);
  setTimeout(() => t.remove(), isError ? 6000 : 2500);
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

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
/** Date and time without seconds, for table columns. */
const fmtShort = (iso) =>
  iso ? new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '—';
const ago = (iso) => {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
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
  if (!source) {
    source = new EventSource('/api/v1/events');
    for (const type of [
      'device.online',
      'device.offline',
      'device.state',
      'device.event',
      'device.config.applied',
      'deployment',
      'resync',
    ]) {
      source.addEventListener(type, (e) => {
        const data = e.data ? JSON.parse(e.data) : {};
        for (const l of listeners) l(type, data);
      });
    }
  }
  return () => listeners.delete(fn);
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

// --------------------------------------------------------------------------- devices list

async function devicesPage() {
  document.title = 'Panels · Panelkeeper';
  const grid = h('div', { class: 'grid' });
  const summary = h('span', { class: 'muted small' });
  main.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('h1', {}, 'Panels', summary),
      h('a', { class: 'button primary', href: '/enroll' }, 'Add a panel'),
    ),
    grid,
  );
  const thumbs = new Map();

  const render = async () => {
    const { devices } = await api('/devices');
    const online = devices.filter((d) => d.online).length;
    summary.textContent = devices.length
      ? `${devices.length} ${devices.length === 1 ? 'panel' : 'panels'} · ${online} online`
      : '';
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
    grid.replaceChildren(
      ...devices.map((d) => {
        let img = thumbs.get(d.id);
        if (!img) {
          img = h('img', { class: 'thumb', alt: '' });
          thumbs.set(d.id, img);
        }
        img.dataset.online = String(d.online);
        if (d.online && !img.src) refreshThumb(d.id, img);
        const s = d.state ?? {};
        return h(
          'a',
          { class: 'card device-card', href: `/devices/${encodeURIComponent(d.id)}` },
          h(
            'div',
            { class: 'thumb-box' },
            img,
            d.online ? null : h('span', { class: 'seen' }, `Offline · seen ${ago(d.lastSeenAt)}`),
          ),
          h(
            'div',
            { class: 'head' },
            h('span', {
              class: `dot ${d.online ? 'on' : ''}`,
              title: d.online ? 'Online' : 'Offline',
            }),
            h('strong', {}, d.name),
            h('span', { class: 'chip' }, platformName(d.platform)),
          ),
          h(
            'div',
            { class: 'meta' },
            battery(s.battery),
            h(
              'span',
              { title: 'Brightness' },
              `☀ ${pct(s.screen?.brightness)}${s.screen?.on === false ? ' (off)' : ''}`,
            ),
          ),
          h('div', { class: 'url', title: s.kiosk?.url ?? '' }, s.kiosk?.url ?? ''),
          h(
            'div',
            { class: 'foot' },
            h('span', {}, d.model ?? ''),
            h('span', { class: 'mono' }, d.agentVersion ?? ''),
          ),
        );
      }),
    );
  };

  function refreshThumb(id, img) {
    if (img.dataset.online !== 'true') return;
    img.src = `/api/v1/devices/${encodeURIComponent(id)}/screen.jpg?maxWidth=480&t=${Date.now()}`;
  }

  await render();
  const timer = setInterval(() => {
    if (document.visibilityState === 'visible')
      for (const [id, img] of thumbs) refreshThumb(id, img);
  }, 10_000);
  const off = onEvent(debounce((type) => type !== 'device.event' && render().catch(() => {}), 300));
  return () => {
    clearInterval(timer);
    off();
  };
}

// --------------------------------------------------------------------------- device detail

/** A labelled line in the Controls card: the label in one column, the control in the next. */
const control = (label, el) =>
  h('div', { class: 'control' }, h('span', { class: 'small muted' }, label), el);

/** A camera's name, numbered if another has the same. Linux calls one "Name: Nam", cut short. */
function cameraName(cameras, i) {
  const names = cameras.map((c) => c.label.split(':')[0].trim() || c.id);
  const same = names.filter((n) => n === names[i]).length > 1;
  return same ? `${names[i]} ${i + 1}` : names[i];
}

async function devicePage(id) {
  let d = await api(`/devices/${encodeURIComponent(id)}`);
  document.title = `${d.name} · Panelkeeper`;
  const enc = encodeURIComponent(id);
  const cmd = (name, params = {}) =>
    api(`/devices/${enc}/commands`, { method: 'POST', body: { name, params } }).then((r) => {
      if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
      return r.data;
    });
  const has = (cap) => d.capabilities.includes(cap);

  // Header
  const dot = h('span', { class: 'dot' });
  const title = h('span', {}, d.name);
  const rename = h(
    'button',
    {
      class: 'small',
      onclick: action(async () => {
        const name = prompt('New name', d.name);
        if (!name) return;
        d = { ...d, ...(await api(`/devices/${enc}`, { method: 'PATCH', body: { name } })) };
        title.textContent = d.name;
      }),
    },
    'Rename',
  );
  const statusLine = h('div', { class: 'muted small' });

  // Live screen / cameras. Each picture keeps its shape before its first frame arrives, so the page
  // below it doesn't jump: the screen from the size the device reported, a camera at 4:3, and each
  // takes its real shape from that first frame.
  const shape = (img, w, h) => {
    if (w > 0 && h > 0) img.style.aspectRatio = `${w} / ${h}`;
  };
  const shapeFromFrame = (img) =>
    img.addEventListener('load', () => shape(img, img.naturalWidth, img.naturalHeight));
  const screen = h('img', { class: 'screen', alt: 'Screen' });
  shape(screen, d.display?.width ?? 16, d.display?.height ?? 10);
  shapeFromFrame(screen);
  let screenOn = true;
  // Large view: the screen over the whole window, and the whole display where the browser allows.
  let large = false;
  const closeLarge = h('button', { class: 'close-large', onclick: () => setLarge(false) }, 'Close');
  const screenBox = h('div', { class: 'screen-box' }, screen, closeLarge);
  const largeBtn = h('button', { onclick: () => setLarge(true) }, 'Large view');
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
  const screenBtn = h('button', {
    onclick: () => {
      screenOn = !screenOn;
      syncMedia();
    },
  });
  const cameras = (has('camera') ? d.cameras : []).map((c, i, all) => {
    const name = all.length > 1 ? cameraName(all, i) : 'camera';
    const cam = {
      id: c.id,
      name,
      on: false,
      img: h('img', { class: 'screen', alt: name, title: name, hidden: true }),
    };
    shape(cam.img, 4, 3);
    shapeFromFrame(cam.img);
    cam.btn = h('button', {
      onclick: () => {
        cam.on = !cam.on;
        syncMedia();
      },
    });
    return cam;
  });
  function syncMedia() {
    const visible = document.visibilityState === 'visible' && d.online;
    const want = (on, img, path) => {
      const src = on && visible ? `/api/v1/devices/${enc}/${path}` : '';
      if ((img.getAttribute('src') ?? '') !== src) {
        if (src) img.src = src;
        else img.removeAttribute('src');
      }
      img.hidden = !on;
    };
    want(screenOn, screen, `screen.mjpeg?fps=4&maxWidth=${large ? 1920 : 1024}`);
    largeBtn.hidden = !screenOn;
    if (!screenOn) setLarge(false);
    for (const c of cameras) {
      want(c.on, c.img, `camera.mjpeg?fps=4&maxWidth=640&cameraId=${encodeURIComponent(c.id)}`);
      c.btn.textContent = `${c.on ? 'Hide' : 'Show'} ${c.name}`;
    }
    screenBtn.textContent = screenOn ? 'Hide live screen' : 'Show live screen';
  }
  document.addEventListener('visibilitychange', syncMedia);

  // Remote touch and keys on the live screen (protocol Decision 17). Commands go strictly in
  // order, and a drag sends only its latest point while the previous one is on its way.
  const inputHint = h(
    'div',
    { class: 'small muted', hidden: !has('input') },
    'Click, tap or drag on the screen to touch the panel. While the screen has focus, typing and pasting go to the panel too.',
  );
  if (has('input')) {
    screen.tabIndex = 0;
    screen.classList.add('remote');
    screen.draggable = false;
    let chain = Promise.resolve();
    let pendingMove = null;
    let lastError = 0;
    const failed = (err) => {
      if (Date.now() - lastError > 3000) toast(err.message, true);
      lastError = Date.now();
    };
    const send = (name, params) => {
      chain = chain.then(() => cmd(name, params)).catch(failed);
    };
    const sendMove = (point) => {
      if (pendingMove) return void (pendingMove.point = point);
      pendingMove = { point };
      chain = chain
        .then(() => {
          const { point: p } = pendingMove;
          pendingMove = null;
          return cmd('input.touch', { action: 'move', ...p });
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
      if (ev.button !== 0) return;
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
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return; // shortcuts stay in this browser; paste below
      if (named.has(ev.key)) send('input.key', { key: ev.key });
      else if ([...ev.key].length === 1) send('input.key', { text: ev.key });
      else return;
      ev.preventDefault();
    });
    screen.addEventListener('paste', (ev) => {
      const text = ev.clipboardData?.getData('text') ?? '';
      ev.preventDefault();
      // input.key takes at most 1000 characters at a time.
      const chars = [...text];
      for (let i = 0; i < chars.length; i += 1000)
        send('input.key', { text: chars.slice(i, i + 1000).join('') });
    });
  }

  // Controls
  const urlInput = h('input', {
    type: 'url',
    placeholder: 'https://…',
    'aria-label': 'Page address',
  });
  const persistUrl = h('input', { type: 'checkbox', checked: true });
  const brightness = h('input', { type: 'range', min: 0, max: 100, 'aria-label': 'Brightness' });
  const brightnessLabel = h('span', { class: 'small', style: 'min-width: 2.5rem' });
  brightness.addEventListener(
    'input',
    () => (brightnessLabel.textContent = `${brightness.value}%`),
  );
  brightness.addEventListener(
    'change',
    action(() => cmd('display.setBrightness', { value: Number(brightness.value), persist: true })),
  );
  // Rotation is a config field per platform: linux.rotation, android.rotation (docs/02 Decision 15).
  const rotationSection = d.platform === 'android' ? 'android' : 'linux';
  const rotation = h(
    'select',
    { 'aria-label': 'Rotation' },
    d.platform === 'android' && h('option', { value: 'auto' }, 'Auto (tablet decides)'),
    h('option', { value: 'normal' }, 'Normal'),
    h('option', { value: '90' }, '90° clockwise'),
    h('option', { value: '180' }, '180° (upside down)'),
    h('option', { value: '270' }, '90° counter-clockwise'),
  );
  rotation.value = d.config?.[rotationSection]?.rotation ?? rotation.options[0].value;
  rotation.addEventListener(
    'change',
    action(async () => {
      const value = rotation.value;
      await api(`/devices/${enc}/config`, {
        method: 'PATCH',
        body: { [rotationSection]: { rotation: value } },
      });
      d.config = {
        ...d.config,
        [rotationSection]: { ...d.config?.[rotationSection], rotation: value },
      };
      await loadConfig();
    }, 'Rotation saved and pushed'),
  );
  // A camera's picture turns on its own, by config cameras.<id>.rotation (docs/02 Decision 16).
  const cameraRotations = cameras.map((c) => {
    const select = h(
      'select',
      { 'aria-label': `${c.name} rotation` },
      h('option', { value: 'normal' }, 'Normal'),
      h('option', { value: '90' }, '90° clockwise'),
      h('option', { value: '180' }, '180° (upside down)'),
      h('option', { value: '270' }, '90° counter-clockwise'),
    );
    select.value = d.config?.cameras?.[c.id]?.rotation ?? 'normal';
    select.addEventListener(
      'change',
      action(async () => {
        const value = select.value;
        await api(`/devices/${enc}/config`, {
          method: 'PATCH',
          body: { cameras: { [c.id]: { rotation: value } } },
        });
        d.config = {
          ...d.config,
          cameras: { ...d.config?.cameras, [c.id]: { rotation: value } },
        };
        // A stream keeps the rotation it started with: start the picture again.
        c.img.removeAttribute('src');
        syncMedia();
        await loadConfig();
      }, 'Camera rotation saved and pushed'),
    );
    const label = `${c.name[0].toUpperCase()}${c.name.slice(1)} rotation`;
    return control(label, select);
  });
  const controls = h(
    'div',
    { class: 'card stack' },
    h('h2', {}, 'Controls'),
    h(
      'div',
      { class: 'url-row' },
      urlInput,
      h('label', { class: 'small' }, persistUrl, 'Make default'),
      h(
        'button',
        {
          class: 'primary',
          onclick: action(
            () => cmd('kiosk.loadUrl', { url: urlInput.value, persist: persistUrl.checked }),
            'Loaded',
          ),
        },
        'Load',
      ),
    ),
    control(
      'Brightness',
      h('div', { class: 'row' }, h('div', { class: 'grow' }, brightness), brightnessLabel),
    ),
    control('Rotation', rotation),
    ...cameraRotations,
    h(
      'div',
      { class: 'row' },
      h(
        'button',
        { onclick: action(() => cmd('display.setPower', { on: true }), 'Screen on') },
        'Screen on',
      ),
      h(
        'button',
        { onclick: action(() => cmd('display.setPower', { on: false }), 'Screen off') },
        'Screen off',
      ),
      h('button', { onclick: action(() => cmd('kiosk.reload', {}), 'Reloaded') }, 'Reload'),
      has('kiosk.maintenance') &&
        h(
          'button',
          {
            onclick: action(
              () => cmd('kiosk.maintenance', { minutes: 10 }),
              'Maintenance mode for 10 min',
            ),
          },
          'Maintenance 10 min',
        ),
      h(
        'button',
        {
          class: 'danger',
          disabled: !has('device.reboot'),
          onclick: action(async () => {
            if (confirm(`Reboot ${d.name}? It will be back in about a minute.`))
              await cmd('device.reboot', {});
          }, 'Rebooting'),
        },
        'Reboot',
      ),
    ),
  );

  // State
  const stateBox = h('dl', { class: 'kv small' });
  function renderState() {
    const s = d.state ?? {};
    dot.className = `dot ${d.online ? 'on' : ''}`;
    statusLine.textContent = `${d.online ? 'Online' : `Offline · last seen ${ago(d.lastSeenAt)}`} · ${platformName(d.platform)} · ${d.model ?? 'unknown model'} · agent ${d.agentVersion ?? '?'} · ${d.id}`;
    if (document.activeElement !== brightness && s.screen?.brightness != null) {
      brightness.value = s.screen.brightness;
      brightnessLabel.textContent = `${s.screen.brightness}%`;
    }
    if (document.activeElement !== urlInput && !urlInput.value)
      urlInput.value = s.kiosk?.url ?? d.config?.kiosk?.url ?? '';
    const rows = [
      [
        'Screen',
        s.screen
          ? `${s.screen.on === null ? '?' : s.screen.on ? 'on' : 'off'}, ${pct(s.screen.brightness)}`
          : '—',
      ],
      ['Page', s.kiosk ? `${s.kiosk.title ?? ''} ${s.kiosk.url ?? ''}`.trim() || '—' : '—'],
      ['Page error', s.kiosk?.lastError ?? '—'],
      [
        'Battery',
        s.battery
          ? `${pct(s.battery.level)}${s.battery.charging ? ', charging' : ''}${s.battery.health ? `, ${s.battery.health}` : ''}${s.battery.temperatureC != null ? `, ${s.battery.temperatureC} °C` : ''}`
          : '—',
      ],
      [
        'Network',
        s.network
          ? `${s.network.ip ?? '?'} ${s.network.ssid ? `on ${s.network.ssid}` : ''} ${s.network.rssiDbm != null ? `(${s.network.rssiDbm} dBm)` : ''}`
          : '—',
      ],
      [
        'System',
        s.system
          ? `up ${s.system.uptimeS != null ? Math.round(s.system.uptimeS / 3600) + ' h' : '?'}, CPU ${s.system.cpuTempC ?? '?'} °C, ${s.system.memFreeMb ?? '?'} MB free RAM, ${s.system.storageFreeMb ?? '?'} MB free disk`
          : '—',
      ],
      ['Last touch', fmtTime(s.lastInteractionAt)],
      ['Config', `v${d.configVersion ?? '?'} desired, v${d.appliedConfigVersion ?? '?'} applied`],
      ['Capabilities', d.capabilities.join(', ') || '—'],
    ];
    stateBox.replaceChildren(...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
  }

  // Settings: a control for every config field. Each saves only its own field (a merge patch), so
  // two people changing different settings don't undo each other.
  const settingsBody = h('div', { class: 'stack' });
  const configAt = (path) => path.split('.').reduce((o, k) => o?.[k], d.config);
  const patchFor = (path, value) => path.split('.').reduceRight((v, k) => ({ [k]: v }), value);
  // Draws the settings again afterwards, also after a refusal, so they show what is saved.
  const saveConfig = (patch, okText = 'Saved and pushed') =>
    action(async () => {
      try {
        await api(`/devices/${enc}/config`, { method: 'PATCH', body: patch });
      } finally {
        await loadConfig({ redraw: true }).catch(() => {});
      }
    }, okText)();
  const settingRow = (label, control, hint) =>
    h(
      'label',
      { class: 'setting' },
      h('span', { class: 'small muted' }, label),
      control,
      hint && h('span', { class: 'small muted hint' }, hint),
    );
  const numberSetting = (label, path, { min, max, step = 1, hint } = {}) => {
    const input = h('input', { type: 'number', min, max, step, value: configAt(path) ?? '' });
    input.addEventListener('change', () => {
      if (!input.reportValidity() || input.value === '') return;
      saveConfig(patchFor(path, Number(input.value)));
    });
    return settingRow(label, input, hint);
  };
  const textSetting = (label, path, { hint, list } = {}) => {
    const input = h('input', { type: 'text', value: configAt(path) ?? '', list });
    input.addEventListener('change', () => saveConfig(patchFor(path, input.value.trim())));
    return settingRow(label, input, hint);
  };
  const timeSetting = (label, path) => {
    const input = h('input', { type: 'time', value: configAt(path) ?? '', required: true });
    input.addEventListener('change', () => {
      if (input.reportValidity()) saveConfig(patchFor(path, input.value));
    });
    return settingRow(label, input);
  };
  const checkSetting = (label, path, { hint, confirmOn, disabled } = {}) => {
    const input = h('input', { type: 'checkbox', checked: configAt(path) === true, disabled });
    input.addEventListener('change', () => {
      if (input.checked && confirmOn && !confirm(confirmOn)) {
        input.checked = false;
        return;
      }
      saveConfig(patchFor(path, input.checked));
    });
    return h(
      'label',
      { class: 'setting check' },
      input,
      h('span', {}, label),
      hint && h('span', { class: 'small muted hint' }, hint),
    );
  };
  const selectSetting = (label, path, options, { hint } = {}) => {
    const current = configAt(path);
    const select = h(
      'select',
      {},
      ...options.map(([value, text]) => h('option', { value: JSON.stringify(value) }, text)),
    );
    select.value = JSON.stringify(current ?? options[0][0]);
    select.addEventListener('change', () => saveConfig(patchFor(path, JSON.parse(select.value))));
    return settingRow(label, select, hint);
  };
  const section = (heading, ...rows) =>
    h('fieldset', { class: 'settings' }, h('legend', {}, heading), ...rows.filter(Boolean));

  // display.schedule: a list saved whole, because a merge patch replaces arrays.
  const scheduleEditor = () => {
    const rows = (configAt('display.schedule') ?? []).map((e) => ({ ...e }));
    const list = h('div', { class: 'stack' });
    const save = () => saveConfig({ display: { schedule: rows } }, 'Schedule saved and pushed');
    const draw = () =>
      list.replaceChildren(
        ...rows.map((e, i) => {
          const from = h('input', {
            type: 'time',
            value: e.from,
            required: true,
            'aria-label': 'From',
          });
          const to = h('input', { type: 'time', value: e.to, required: true, 'aria-label': 'To' });
          const level = h('input', {
            type: 'number',
            min: 0,
            max: 100,
            value: e.brightness,
            'aria-label': 'Brightness in percent',
          });
          const changed = () => {
            if (![from, to, level].every((x) => x.reportValidity())) return;
            rows[i] = { from: from.value, to: to.value, brightness: Number(level.value) };
            save();
          };
          for (const x of [from, to, level]) x.addEventListener('change', changed);
          const remove = h(
            'button',
            {
              class: 'small',
              onclick: () => {
                rows.splice(i, 1);
                save();
              },
            },
            'Remove',
          );
          return h(
            'div',
            { class: 'sched' },
            h('span', {}, from, 'to', to),
            h('span', {}, level, '%', remove),
          );
        }),
        h(
          'button',
          {
            class: 'small',
            onclick: () => {
              rows.push({ from: '23:00', to: '06:30', brightness: 5 });
              save();
            },
          },
          'Add a time',
        ),
      );
    draw();
    return h(
      'div',
      { class: 'setting' },
      h('span', { class: 'small muted' }, 'Brightness by time of day'),
      list,
      h(
        'span',
        { class: 'small muted hint' },
        'Local time; a window may cross midnight. Outside them, the brightness above applies.',
      ),
    );
  };

  // android.hiddenPackages: one package per line, saved whole.
  const packagesSetting = () => {
    const area = h('textarea', { rows: 3, spellcheck: 'false' });
    area.value = (configAt('android.hiddenPackages') ?? []).join('\n');
    area.addEventListener('change', () => {
      const list = area.value
        .split(/[\s,]+/)
        .map((p) => p.trim())
        .filter(Boolean);
      saveConfig({ android: { hiddenPackages: list } });
    });
    return settingRow('Hidden apps', area, 'Package names, one per line.');
  };

  // android.maintenancePin is stored as a hash (05-agent-android.md Decision 6). It is made here,
  // in the browser, in hash-pin's format, so the PIN itself never leaves the page.
  const pinSetting = () => {
    const set = configAt('android.maintenancePin') != null;
    return h(
      'div',
      { class: 'setting' },
      h('span', { class: 'small muted' }, 'Maintenance PIN'),
      h(
        'div',
        { class: 'row' },
        h('span', {}, set ? 'Set' : 'Not set: the tap-gesture exit is off'),
        h(
          'button',
          {
            class: 'small',
            onclick: async () => {
              const pin = prompt('New maintenance PIN (at least 6 digits)');
              if (pin === null) return;
              if (!/^\d{6,}$/.test(pin)) return toast('Use at least 6 digits.', true);
              saveConfig(
                { android: { maintenancePin: await hashPin(pin) } },
                'PIN saved and pushed',
              );
            },
          },
          set ? 'Change' : 'Set',
        ),
        set &&
          h(
            'button',
            {
              class: 'small',
              onclick: () => {
                if (confirm('Remove the PIN? The tap-gesture exit stops working.'))
                  saveConfig({ android: { maintenancePin: null } }, 'PIN removed');
              },
            },
            'Remove',
          ),
      ),
    );
  };

  const zones =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const zoneList = h('datalist', { id: 'tz-list' }, ...zones.map((z) => h('option', { value: z })));
  const where = [
    ['auto', 'Automatic: the tablet if it can'],
    ['tablet', 'The tablet'],
    ['controller', 'The controller'],
  ];
  function renderSettings(redraw = false) {
    // A refresh from elsewhere waits while someone is using the settings.
    if (!redraw && settingsBody.contains(document.activeElement)) return;
    const linuxExec = configAt('linux.execAllowed') === true;
    // Sections that don't apply are false; replaceChildren would show them as text.
    const sections = [
      zoneList,
      section(
        'Page',
        numberSetting('Zoom', 'kiosk.zoom', { min: 0.25, max: 5, step: 0.05, hint: '1 = 100 %' }),
        numberSetting('Reload after an error', 'kiosk.reloadOnErrorS', {
          min: 0,
          hint: 'Seconds; 0 = never.',
        }),
        textSetting('User-agent suffix', 'kiosk.userAgentSuffix', {
          hint: 'Added to the browser user agent, so pages can tell a panel apart.',
        }),
      ),
      section(
        'Screen',
        numberSetting('Turn off after', 'display.screenTimeoutS', {
          min: 0,
          hint: 'Seconds without a touch; 0 = never.',
        }),
        selectSetting('When off', 'display.offMode', [
          ['black', 'Black: brightness 0 and a black page; a touch wakes it'],
          ['off', 'Off: panel truly off; a touch may not wake it'],
        ]),
        checkSetting('A touch turns the screen on', 'display.wakeOnTouch'),
        scheduleEditor(),
      ),
      has('camera') &&
        section(
          'Cameras',
          selectSetting('Live video is encoded by', 'video.encoder', where),
          selectSetting('Watch for people with', 'detection.cameraId', [
            [null, 'No camera'],
            ...cameras.map((c) => [c.id, c.name[0].toUpperCase() + c.name.slice(1)]),
          ]),
          selectSetting('Pictures are looked at by', 'detection.where', where),
          checkSetting('Turn the screen on when someone comes', 'detection.wakeScreen'),
        ),
      section(
        'System',
        textSetting('Time zone', 'timezone', { list: 'tz-list', hint: 'For the schedule.' }),
        h(
          'div',
          { class: 'row' },
          timeSetting('System updates from', 'updates.osWindow.from'),
          timeSetting('to', 'updates.osWindow.to'),
        ),
        numberSetting('Report state every', 'telemetryIntervalS', { min: 10, hint: 'Seconds.' }),
      ),
      d.platform === 'android' &&
        section(
          'Android',
          checkSetting('Show the status bar', 'android.statusBar'),
          packagesSetting(),
          pinSetting(),
        ),
      d.platform === 'linux' &&
        section(
          'Linux',
          numberSetting('Charge limit', 'linux.chargeLimit', {
            min: 50,
            max: 100,
            hint: 'Percent, if the hardware supports it.',
          }),
          checkSetting('Allow remote commands (system.exec)', 'linux.execAllowed', {
            confirmOn: `Allow remote commands on ${d.name}? The admin can then run any command on it.`,
          }),
          checkSetting('Run them as root', 'linux.execAsRoot', {
            disabled: !linuxExec,
            confirmOn: `Run remote commands on ${d.name} as root?`,
          }),
        ),
    ];
    settingsBody.replaceChildren(...sections.filter(Boolean));
  }
  const settingsCard = h('div', { class: 'card stack' }, h('h2', {}, 'Settings'), settingsBody);

  // Config editor
  const configArea = h('textarea', { rows: 18, spellcheck: 'false' });
  const configMsg = h('div', { class: 'small' });
  const loadConfig = async ({ redraw = false } = {}) => {
    const c = await api(`/devices/${enc}/config`);
    d.config = c.config;
    renderSettings(redraw);
    configArea.value = JSON.stringify(c.config, null, 2);
    configMsg.className = c.applyErrors ? 'small error' : 'small muted';
    configMsg.textContent = c.applyErrors
      ? `The panel rejected v${c.appliedVersion}: ${c.applyErrors.map((e) => `${e.path} ${e.message}`).join('; ')}`
      : `Version ${c.configVersion}, the panel has applied v${c.appliedVersion ?? '—'}.`;
  };
  const configCard = h(
    'div',
    { class: 'card stack' },
    h('h2', {}, 'Config as JSON'),
    h(
      'p',
      { class: 'small muted' },
      'Everything above, in one place. Saving merges it into the stored config.',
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
            await loadConfig({ redraw: true });
          }, 'Config saved and pushed'),
        },
        'Save',
      ),
      h('button', { onclick: action(loadConfig) }, 'Revert'),
    ),
    configMsg,
  );

  // Events, logs, audit
  const eventsList = h('tbody');
  const eventsEmpty = h(
    'p',
    { class: 'small muted' },
    'Events from the panel appear here while this page is open.',
  );
  const addEvent = (when, what) => {
    eventsEmpty.hidden = true;
    eventsList.prepend(
      h(
        'tr',
        {},
        h('td', { class: 'muted nowrap' }, new Date(when).toLocaleTimeString()),
        h('td', { class: 'wrap' }, what),
      ),
    );
    while (eventsList.children.length > 50) eventsList.lastChild.remove();
  };
  const logsPre = h('pre', { hidden: true });
  const auditBody = h('tbody');
  const loadAudit = async () => {
    const { entries } = await api(`/audit?deviceId=${enc}&limit=30`);
    auditBody.replaceChildren(
      ...rowsOr(
        entries.map((e) =>
          h(
            'tr',
            {},
            h('td', { class: 'muted nowrap' }, fmtShort(e.ts)),
            h('td', {}, e.actor),
            h('td', { class: 'nowrap' }, e.action),
            h(
              'td',
              { class: 'small' },
              e.result && typeof e.result === 'object' && 'ok' in e.result
                ? e.result.ok
                  ? 'ok'
                  : (e.result.error?.code ?? 'failed')
                : '',
            ),
          ),
        ),
        4,
        'Nothing yet.',
      ),
    );
  };

  main.replaceChildren(
    h('h1', {}, dot, title, rename),
    statusLine,
    h(
      'div',
      { class: 'cols', style: 'margin-top: 1rem' },
      h(
        'div',
        { class: 'stack' },
        h(
          'div',
          { class: 'card stack' },
          screenBox,
          inputHint,
          ...cameras.map((c) => c.img),
          h(
            'div',
            { class: 'row' },
            screenBtn,
            largeBtn,
            cameras.map((c) => c.btn),
          ),
        ),
        controls,
        settingsCard,
        configCard,
      ),
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'card' }, h('h2', {}, 'State'), stateBox),
        h(
          'div',
          { class: 'card' },
          h('h2', {}, 'Recent events'),
          eventsEmpty,
          h('div', { class: 'table-wrap' }, h('table', {}, eventsList)),
        ),
        h(
          'div',
          { class: 'card stack' },
          h(
            'div',
            { class: 'row' },
            h('h2', { class: 'grow', style: 'margin:0' }, 'Agent log'),
            h(
              'button',
              {
                onclick: action(async () => {
                  const r = await cmd('logs.tail', { lines: 200 });
                  logsPre.textContent = r.lines.join('\n');
                  logsPre.hidden = false;
                  logsPre.scrollTop = logsPre.scrollHeight;
                }),
              },
              'Fetch last 200 lines',
            ),
          ),
          logsPre,
        ),
        h(
          'div',
          { class: 'card' },
          h('h2', {}, 'Audit'),
          table(['When', 'Who', 'What', 'Result'], auditBody),
        ),
        h(
          'div',
          { class: 'card stack' },
          h('h2', {}, 'Danger zone'),
          h(
            'p',
            { class: 'small muted' },
            'Revoking deletes nothing on the panel; it disconnects it and refuses its credentials. Re-enroll to use it again.',
          ),
          h(
            'button',
            {
              class: 'danger',
              onclick: action(async () => {
                if (!confirm(`Revoke ${d.name}? It will be disconnected and must be re-enrolled.`))
                  return;
                await api(`/devices/${enc}`, { method: 'DELETE' });
                navigate('/');
              }),
            },
            'Revoke panel',
          ),
        ),
      ),
    ),
  );

  renderState();
  syncMedia();
  await Promise.all([loadConfig(), loadAudit()]);

  const refresh = debounce(async () => {
    d = await api(`/devices/${enc}`);
    renderState();
    syncMedia();
  }, 200);
  const off = onEvent((type, data) => {
    if (type === 'resync') return refresh();
    if (data.deviceId !== id) return;
    if (type === 'device.event')
      addEvent(
        data.ts,
        `${data.event} ${Object.keys(data.data ?? {}).length ? JSON.stringify(data.data) : ''}`,
      );
    else if (type === 'device.config.applied') {
      addEvent(data.ts, `config v${data.configVersion} ${data.ok ? 'applied' : 'rejected'}`);
      loadConfig().catch(() => {});
    } else if (type === 'deployment')
      addEvent(
        data.ts,
        `update ${data.version}: ${data.status}${data.error ? ` (${data.error})` : ''}`,
      );
    else
      addEvent(
        data.ts,
        type === 'device.state'
          ? `state ${JSON.stringify(data.patch)}`
          : type.replace('device.', ''),
      );
    refresh();
    if (type !== 'device.state') loadAudit().catch(() => {});
  });
  return () => {
    off();
    document.removeEventListener('visibilitychange', syncMedia);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.documentElement.style.overflow = '';
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    screen.removeAttribute('src');
    for (const c of cameras) c.img.removeAttribute('src');
  };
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

const REPO = 'https://github.com/thomassidor/panelkeeper/blob/main';

async function enrollPage() {
  document.title = 'Add a panel · Panelkeeper';
  const [info, { devices: known }] = await Promise.all([api('/info'), api('/devices')]);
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
  const ttl = h('input', { type: 'number', min: 1, max: 720, value: 24 });
  const uses = h('input', { type: 'number', min: 1, max: 100, value: 1 });
  const ssid = h('input', { ...noAutofill });
  const password = h('input', {
    ...noAutofill,
    class: 'masked',
    spellcheck: 'false',
    autocapitalize: 'off',
  });
  // The QR code makes the tablet download the app from here, so it needs an uploaded one.
  const needsApp = h(
    'p',
    { class: 'notice warn' },
    'Upload the Android app first: new Android tablets download it from Panelkeeper while they set up. ',
    h('a', { href: '/updates' }, 'Go to Updates'),
    '.',
  );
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
    'A Linux tablet’s Wi-Fi goes in the installer, with the values you get in the next step.',
  );
  const syncPlatform = () => {
    const android = platform.value === 'android';
    wifi.hidden = !android;
    linuxWifi.hidden = android;
    needsApp.hidden = !android || Boolean(info.androidSignatureChecksum);
  };
  platform.addEventListener('change', syncPlatform);
  syncPlatform();
  const result = h('div', { class: 'stack' });
  const tokens = h('tbody');
  const showOld = h('input', { type: 'checkbox' });
  const oldCount = h('span');
  let shownTokenId = null; // the setup code whose values the result panel shows

  const loadTokens = async () => {
    const { tokens: list } = await api('/enrollment-tokens');
    const old = list.filter((t) => !t.active);
    oldCount.textContent = `Show used and expired (${old.length})`;
    showOld.parentElement.hidden = old.length === 0;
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
        if (platform.value === 'android' && ssid.value)
          body.wifi = { ssid: ssid.value, password: password.value || undefined };
        const r = await api('/enrollment-tokens', { method: 'POST', body });
        password.value = '';
        showResult(r, body);
        shownTokenId = r.id;
        await loadTokens();
      }),
    },
    h('label', {}, h('span', {}, 'Type of tablet'), platform),
    needsApp,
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
    h('div', {}, h('button', { class: 'primary', type: 'submit' }, 'Create setup code')),
  );

  /** Numbered steps; each item may be a string or a list of nodes. */
  const steps = (...items) => h('ol', { class: 'steps' }, ...items.map((i) => h('li', {}, i)));
  const copyButton = (text) =>
    h('button', { onclick: action(() => navigator.clipboard.writeText(text), 'Copied') }, 'Copy');
  const docLink = (path, text) =>
    h('a', { href: `${REPO}/${path}`, target: '_blank', rel: 'noopener' }, text);

  function showResult(r, body) {
    const parts = [
      h('h2', {}, `Set up “${body.label}”`),
      h(
        'p',
        { class: 'small muted' },
        `This code works until ${fmtTime(r.expiresAt)}${body.maxUses > 1 ? ` for ${body.maxUses} tablets` : ''}. It is shown only now.`,
      ),
    ];
    if (r.linux) {
      const env = Object.entries(r.linux)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n');
      parts.push(
        steps(
          [
            'Put these values, and the tablet’s Wi-Fi, in the Linux installer’s ',
            h('code', {}, '.env'),
            ' (',
            docLink('installer-linux/README.md', 'how'),
            '):',
          ],
          ['Build the installer with ', h('code', {}, 'build.sh'), ' and write it to a USB stick.'],
          'Boot the tablet from the stick, hold a finger on the screen to confirm that it may erase the disk, and wait until it powers off.',
          'Turn the tablet on. It shows up on the Panels page.',
        ),
        h('pre', {}, env),
        h('div', {}, copyButton(env)),
      );
    }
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
        img,
        h(
          'details',
          {},
          h('summary', {}, 'Setting it up over USB instead?'),
          h(
            'p',
            { class: 'small muted' },
            'Use this code with the steps in ',
            docLink('agent-android/README.md', 'the Android README'),
            ':',
          ),
          h('pre', {}, r.token),
          h('div', {}, copyButton(r.token)),
        ),
      );
    }
    result.replaceChildren(h('div', { class: 'card stack' }, ...parts));
    result.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // A tablet that connects for the first time while this page is open: offer to open it.
  const off = onEvent(async (type, data) => {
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
  });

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
  return off;
}

// --------------------------------------------------------------------------- updates

async function updatesPage() {
  document.title = 'Updates · Panelkeeper';
  let devices = [];
  let artifacts = [];
  const file = h('input', { type: 'file', accept: '.pkupdate', 'aria-label': 'Update file' });
  const uploadStatus = h('p', { class: 'small muted' });
  const updates = h('tbody');
  const installs = h('tbody');
  const chooser = h('div');

  /** "2 of 3", the panels of an update's platform that run its version. */
  const onIt = (a) => {
    const all = devices.filter((d) => d.platform === a.platform);
    return all.length
      ? `${all.filter((d) => d.agentVersion === a.version).length} of ${all.length}`
      : '—';
  };

  const drawArtifacts = () => {
    const rows = artifacts.map((a) =>
      h(
        'tr',
        {},
        h('td', { class: 'wrap mono' }, a.version),
        h('td', {}, platformName(a.platform)),
        h('td', { class: 'nowrap' }, onIt(a)),
        h('td', { class: 'nowrap' }, `${Math.round(a.size / 1e6)} MB`),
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
                chooser.replaceChildren();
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
    const boxes = devices
      .filter((d) => d.platform === a.platform)
      .map((d) => {
        const box = h('input', { type: 'checkbox', value: d.id });
        // Unticked when there is nothing to do; ticking it anyway is harmless.
        box.checked = d.agentVersion !== a.version;
        return { box, d };
      });
    const close = () => chooser.replaceChildren();
    chooser.replaceChildren(
      h(
        'div',
        { class: 'card stack' },
        h('h2', {}, `Install ${a.version} on…`),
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
          'The screen goes blank for a few seconds. A panel that can’t connect with the new version within 60 seconds goes back to the old one by itself. Panels that are offline update when they come back.',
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
    chooser.scrollIntoView({ block: 'nearest' });
  }

  // Choosing a file uploads it: there is nothing else to fill in.
  file.addEventListener(
    'change',
    action(async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      uploadStatus.textContent = `Uploading ${Math.round(chosen.size / 1e6)} MB…`;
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
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'card stack' },
        h('h2', {}, 'Upload an update'),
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
      chooser,
      h(
        'div',
        { class: 'card' },
        h('h2', {}, 'Recent installs'),
        table(['Panel', 'Version', 'Status', 'When', ''], installs),
      ),
    ),
  );
  await Promise.all([loadArtifacts(), loadInstalls()]);
  const refresh = debounce(() => loadInstalls().catch(() => {}), 200);
  return onEvent(
    (type) => (type === 'deployment' || type === 'resync' || type === 'device.online') && refresh(),
  );
}

// --------------------------------------------------------------------------- settings

async function settingsPage() {
  document.title = 'Settings · Panelkeeper';
  const info = await api('/info');
  const tokens = h('tbody');
  const created = h('div', { class: 'stack' });
  const showRevoked = h('input', { type: 'checkbox' });
  const revokedCount = h('span');
  const name = h('input', {
    placeholder: 'e.g. Homey',
    required: true,
    maxlength: 64,
  });
  const copy = (text) =>
    h(
      'button',
      { class: 'small', onclick: action(() => navigator.clipboard.writeText(text), 'Copied') },
      'Copy',
    );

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
          copy(info.publicUrl),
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
                h('div', {}, copy(r.token)),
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
          fact('Updates must be signed by', info.artifactPublicKey, { mono: true }),
          fact(
            'Android app signature',
            info.androidSignatureChecksum || 'Not yet: upload the Android app on Updates',
            { mono: Boolean(info.androidSignatureChecksum) },
          ),
          fact('Protocol version', String(info.protocol)),
        ),
        h(
          'p',
          { class: 'small muted' },
          'To change these, edit the controller’s env file (deploy/controller.env) and restart it.',
        ),
      ),
    ),
  );
  await load();
}

// --------------------------------------------------------------------------- router

let cleanup = null;
let routedPath = null;
async function route() {
  if (cleanup) cleanup();
  cleanup = null;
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
    if (m) cleanup = await devicePage(decodeURIComponent(m[1]));
    else if (path === '/enroll') cleanup = await enrollPage();
    else if (path === '/updates') cleanup = await updatesPage();
    else if (path === '/settings') cleanup = await settingsPage();
    else cleanup = await devicesPage();
  } catch (err) {
    main.replaceChildren(h('p', { class: 'error' }, err.message));
  }
}

function navigate(path) {
  history.pushState(null, '', path);
  void route();
}

document.addEventListener('click', (ev) => {
  const a = ev.target instanceof Element ? ev.target.closest('a[href^="/"]') : null;
  if (!a || a.target || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button !== 0) return;
  ev.preventDefault();
  navigate(a.getAttribute('href'));
});
// A change of the hash alone (a panel's tabs) is the page's own business.
window.addEventListener('popstate', () => location.pathname !== routedPath && void route());
void route();
