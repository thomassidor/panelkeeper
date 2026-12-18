// Picks a place on a map, for a panel's location. The map is the controller's own (map.json), so
// nothing is loaded from another site and nobody learns where the panel is (docs/design.md).

const RAD = Math.PI / 180;
const MAX_LATITUDE = 80;
/** Longitude and latitude to the Mercator square from 0 to 1, and back. */
const toX = (lon) => (lon + 180) / 360;
const toY = (lat) => 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2)) / (2 * Math.PI);
const toLon = (x) => x * 360 - 180;
const toLat = (y) => (2 * Math.atan(Math.exp((0.5 - y) * 2 * Math.PI)) - Math.PI / 2) / RAD;
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const clampLat = (lat) => clamp(lat, -MAX_LATITUDE, MAX_LATITUDE);
/** One decimal, about 10 km, is all the sun needs. */
const round = (v) => Math.round(v * 10) / 10 + 0;

/** The city `timeZone` is named after, such as Berlin for Europe/Berlin; undefined without one. */
export function zoneCity(cities, timeZone) {
  const name = (timeZone ?? '').split('/').slice(1).pop()?.replaceAll('_', ' ');
  return name ? cities.find((c) => c[0] === name || c.slice(4).includes(name)) : undefined;
}

/** The nearest city within about 70 km, or undefined. */
export function nearestCity(cities, { latitude, longitude }) {
  let best;
  let least = 0.6;
  for (const c of cities) {
    const d = Math.hypot(c[2] - latitude, (c[1] - longitude) * Math.cos(latitude * RAD));
    if (d < least) [best, least] = [c, d];
  }
  return best;
}

let loading;
function loadMap() {
  loading ??= fetch('/ui/map.json')
    .then((r) => {
      if (!r.ok) throw new Error(`the map didn't load (${r.status})`);
      return r.json();
    })
    .then(({ unit, land, cities }) => ({
      cities,
      outlines: land.map((steps) => {
        const path = new Path2D();
        const box = [1, 1, 0, 0];
        let [x, y] = [0, 0];
        for (let i = 0; i < steps.length; i += 2) {
          x += steps[i];
          y += steps[i + 1];
          const px = toX(x * unit);
          const py = toY(clamp(y * unit, -85, 85));
          if (i) path.lineTo(px, py);
          else path.moveTo(px, py);
          box[0] = Math.min(box[0], px);
          box[1] = Math.min(box[1], py);
          box[2] = Math.max(box[2], px);
          box[3] = Math.max(box[3], py);
        }
        path.closePath();
        return { path, box };
      }),
    }))
    .catch((err) => {
      loading = undefined; // try again next time
      throw err;
    });
  return loading;
}

/**
 * Opens the map in a dialog. `h` makes elements (app.js), `place` is where the pin starts (or
 * null), `timeZone` is where to look without one. Resolves with { latitude, longitude }, or null
 * if it was closed without choosing.
 */
export async function pickPlace({ h, title, intro, saveText, place, timeZone }) {
  const { outlines, cities } = await loadMap();
  let pin = place ? { latitude: place.latitude, longitude: place.longitude } : null;
  const near = pin ? null : zoneCity(cities, timeZone);

  const canvas = h('canvas', {
    class: 'map',
    tabindex: 0,
    role: 'application',
    'aria-label': 'Map. Arrow keys move the pin, plus and minus zoom.',
  });
  const chosen = h('div', { class: 'map-chosen', role: 'status' });
  const problem = h('div', { class: 'small error', role: 'alert' });
  const save = h('button', { class: 'primary', type: 'button' }, saveText);
  const cancel = h('button', { type: 'button' }, 'Cancel');
  const here = h('button', { type: 'button' }, 'Use my location');
  const closer = h('button', { type: 'button', 'aria-label': 'Zoom in' }, '+');
  const further = h('button', { type: 'button', 'aria-label': 'Zoom out' }, '−');
  const dialog = h(
    'dialog',
    { class: 'modal map-dialog', 'aria-labelledby': 'map-title' },
    h('h2', { id: 'map-title' }, title),
    h('p', { class: 'small muted' }, intro),
    h('div', { class: 'map-box' }, canvas, h('div', { class: 'map-zoom' }, closer, further)),
    chosen,
    problem,
    // Browsers only tell pages that came over https.
    h('div', { class: 'map-actions' }, window.isSecureContext && here, cancel, save),
  );
  document.body.append(dialog);
  dialog.showModal();

  // The middle of the view in the Mercator square, and how many pixels the whole square takes.
  const centre = pin ? [pin.longitude, pin.latitude] : near ? [near[1], near[2]] : [10, 30];
  const view = { x: toX(centre[0]), y: toY(clampLat(centre[1])), scale: 0 };
  let width = 0;
  let height = 0;
  let queued = 0;
  const setScale = (scale) => (view.scale = clamp(scale, Math.max(width, 300), 60_000));
  const keepInside = () => {
    view.x = clamp(view.x, 0, 1);
    view.y = clamp(view.y, toY(MAX_LATITUDE), toY(-MAX_LATITUDE));
  };
  const toScreen = (lon, lat) => [
    (toX(lon) - view.x) * view.scale + width / 2,
    (toY(lat) - view.y) * view.scale + height / 2,
  ];
  const draw = () => {
    queued ||= requestAnimationFrame(() => {
      queued = 0;
      paint();
    });
  };
  function paint() {
    const ctx = canvas.getContext('2d');
    const ratio = window.devicePixelRatio || 1;
    const css = getComputedStyle(canvas);
    const colour = (name) => css.getPropertyValue(name).trim();
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = colour('--map-sea');
    ctx.fillRect(0, 0, width, height);

    const left = view.x - width / 2 / view.scale;
    const top = view.y - height / 2 / view.scale;
    const right = left + width / view.scale;
    const bottom = top + height / view.scale;
    ctx.save();
    ctx.scale(view.scale, view.scale);
    ctx.translate(-left, -top);
    ctx.lineWidth = 1 / view.scale;
    ctx.lineJoin = 'round';
    ctx.fillStyle = colour('--map-land');
    ctx.strokeStyle = colour('--map-border');
    for (const { path, box } of outlines) {
      if (box[0] > right || box[2] < left || box[1] > bottom || box[3] < top) continue;
      ctx.fill(path);
      ctx.stroke(path);
    }
    ctx.restore();

    // The largest cities first, and only where there is room for the name.
    ctx.font = `12px ${css.fontFamily}`;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = colour('--text');
    const taken = [];
    for (const [name, lon, lat] of cities) {
      const [x, y] = toScreen(lon, lat);
      if (x < 0 || y < 0 || x > width || y > height) continue;
      const box = [x - 6, y - 9, x + 10 + ctx.measureText(name).width, y + 9];
      if (box[2] > width) continue;
      if (taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1]))
        continue;
      taken.push(box);
      ctx.beginPath();
      ctx.arc(x, y, 2, 0, 2 * Math.PI);
      ctx.fill();
      ctx.fillText(name, x + 6, y);
      if (taken.length >= 40) break;
    }

    if (pin) {
      const [x, y] = toScreen(pin.longitude, pin.latitude);
      ctx.beginPath();
      ctx.arc(x, y - 18, 9, 0.8 * Math.PI, 0.2 * Math.PI);
      ctx.lineTo(x, y);
      ctx.closePath();
      ctx.fillStyle = colour('--danger');
      ctx.strokeStyle = colour('--card');
      ctx.lineWidth = 2;
      ctx.fill();
      ctx.stroke();
    }
  }
  function showChosen() {
    const city = pin && nearestCity(cities, pin);
    chosen.textContent = pin
      ? `${city ? `Near ${city[0]} · ` : ''}${pin.latitude}, ${pin.longitude}`
      : 'Tap the map where the panel is.';
    save.disabled = !pin;
    draw();
  }
  const put = (longitude, latitude) => {
    pin = { latitude: round(clampLat(latitude)), longitude: round(clamp(longitude, -180, 180)) };
    problem.textContent = '';
    showChosen();
  };
  /** Zooms by `factor` and keeps the point at (x, y) on the canvas where it is. */
  const zoom = (factor, x = width / 2, y = height / 2) => {
    const before = view.scale;
    setScale(before * factor);
    const move = 1 / before - 1 / view.scale;
    view.x += (x - width / 2) * move;
    view.y += (y - height / 2) * move;
    keepInside();
    draw();
  };

  const resized = new ResizeObserver(() => {
    const ratio = window.devicePixelRatio || 1;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    // At first about 12 degrees wide around a place, else the whole world.
    setScale(view.scale || (pin || near ? width * 30 : width));
    draw();
  });
  resized.observe(canvas);

  // One finger drags, two zoom, and a tap puts the pin.
  const fingers = new Map();
  let moved = false;
  const at = (e) => {
    const box = canvas.getBoundingClientRect();
    return [e.clientX - box.left, e.clientY - box.top];
  };
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return {
      size: Math.hypot(a[0] - b[0], a[1] - b[1]),
      x: (a[0] + b[0]) / 2,
      y: (a[1] + b[1]) / 2,
    };
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!fingers.size) moved = false;
    if (fingers.size >= 2) return;
    canvas.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, at(e));
    if (fingers.size === 2) moved = true;
  });
  canvas.addEventListener('pointermove', (e) => {
    const from = fingers.get(e.pointerId);
    if (!from) return;
    const to = at(e);
    // A finger is never quite still.
    if (!moved && Math.hypot(to[0] - from[0], to[1] - from[1]) < 6) return;
    moved = true;
    const before = fingers.size === 2 ? spread() : { size: 1, x: from[0], y: from[1] };
    fingers.set(e.pointerId, to);
    const after = fingers.size === 2 ? spread() : { size: 1, x: to[0], y: to[1] };
    view.x -= (after.x - before.x) / view.scale;
    view.y -= (after.y - before.y) / view.scale;
    zoom(after.size / Math.max(1, before.size), after.x, after.y);
  });
  canvas.addEventListener('pointerup', (e) => {
    if (!fingers.delete(e.pointerId) || moved) return;
    const [x, y] = at(e);
    put(
      toLon(view.x + (x - width / 2) / view.scale),
      toLat(view.y + (y - height / 2) / view.scale),
    );
  });
  canvas.addEventListener('pointercancel', (e) => fingers.delete(e.pointerId));
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      zoom(Math.exp(-clamp(e.deltaY, -100, 100) / 250), ...at(e));
    },
    { passive: false },
  );
  canvas.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
      e.key
    ];
    if (step) {
      const from = pin ?? { longitude: toLon(view.x), latitude: toLat(view.y) };
      // At least the tenth of a degree the pin is rounded to.
      const degrees = Math.max(0.1, (360 * 12) / view.scale);
      put(from.longitude + step[0] * degrees, from.latitude - step[1] * degrees);
      view.x = toX(pin.longitude);
      view.y = toY(pin.latitude);
    } else if (e.key === '+' || e.key === '=') zoom(1.6);
    else if (e.key === '-') zoom(1 / 1.6);
    else return;
    e.preventDefault();
  });
  closer.addEventListener('click', () => zoom(2));
  further.addEventListener('click', () => zoom(0.5));
  here.addEventListener('click', () => {
    here.disabled = true;
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        here.disabled = false;
        put(coords.longitude, coords.latitude);
        view.x = toX(pin.longitude);
        view.y = toY(pin.latitude);
        setScale(Math.max(view.scale, width * 30));
        draw();
      },
      () => {
        here.disabled = false;
        problem.textContent = 'This device doesn’t share its location. Tap the map instead.';
      },
      { timeout: 15_000, maximumAge: 3_600_000 },
    );
  });

  showChosen();
  return new Promise((resolve) => {
    let result = null;
    save.addEventListener('click', () => {
      result = pin;
      dialog.close();
    });
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      resized.disconnect();
      dialog.remove();
      resolve(result);
    });
  });
}
