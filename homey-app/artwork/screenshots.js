// Fakes Homey for the Panels widget in screenshots.html. See that page.

const shot = location.hash.slice(1) || 'pictures';
const dark = shot === 'list';
if (dark) document.body.classList.add('dark');

// Today at a time that fits the dashboards' clocks (07:42).
const todayAt = (h, m) => new Date(new Date().setHours(h, m, 0, 0)).toISOString();
const panels = [
  { id: 'kitchen', name: 'Kitchen', battery: 100, charging: true, screenOn: true, brightness: 70 },
  { id: 'hallway', name: 'Hallway', battery: 82, charging: false, screenOn: true, brightness: 45 },
  { id: 'office', name: 'Office', battery: 21, charging: false, screenOn: true, brightness: 60 },
  { id: 'bedroom', name: 'Bedroom', battery: 64, charging: false, offline: todayAt(6, 58) },
].map((p) => ({
  id: p.id,
  name: p.name,
  problem: p.offline ? 'The panel is offline' : null,
  offlineSince: p.offline ?? null,
  screenOn: p.screenOn ?? null,
  brightness: p.brightness ?? null,
  battery: p.battery,
  batteryLow: false,
  charging: p.charging ?? null,
  canTurnOff: true,
  canDim: true,
  canShowScreen: true,
  canShowCamera: true,
}));

// Homey's own padding, text styles and dark colours, which Homey puts in the widget's page.
const homeyStyle = `
  body { --homey-font-family: Roboto, system-ui, sans-serif; font-size: 15px; line-height: 22px; }
  body.homey-widget { padding: 16px; }
  .homey-text-medium { font-size: 15px; line-height: 22px; font-weight: 500; }
  .homey-text-small, .homey-text-small-light { font-size: 13px; line-height: 20px; }
  .homey-text-small-light { color: var(--homey-text-color-light, #54666c); }
  body.homey-dark-mode {
    --homey-text-color: #f2f4f5; --homey-text-color-light: #9aa6aa;
    --homey-color-mono-400: #6b787c; --homey-line-color: #323a3d;
    --homey-color-success: #3ccf91; --homey-color-warning: #f0a33a;
  }`;

async function main() {
  const locale = await (await fetch('../locales/en.json')).json();
  const frame = document.getElementById('widget');
  frame.src = '../widgets/panels/public/index.html';
  await new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
  const win = frame.contentWindow;
  const doc = frame.contentDocument;
  const style = doc.createElement('style');
  style.textContent = homeyStyle;
  doc.head.append(style);
  if (dark) doc.body.classList.add('homey-dark-mode');

  const translate = (key, tags = {}) => {
    const text = key.split('.').reduce((o, k) => o?.[k], locale) ?? key;
    return text.replace(/__(\w+)__/g, (_, t) => String(tags[t]));
  };
  const fit = (height) => (frame.style.height = `${height}px`);
  const homey = {
    __: translate,
    getDeviceIds: () => panels.map((p) => p.id),
    getSettings: () => ({ picture: shot === 'pictures' ? 'screen' : 'none' }),
    ready: ({ height }) => fit(height),
    setHeight: async (height) => fit(height),
    on: () => undefined,
    hapticFeedback: () => undefined,
    api: async (method, path) => {
      if (method === 'GET' && path.startsWith('/?'))
        return { panels: panels.map((p) => ({ ...p })) };
      const id = path.split('/')[2];
      return { picture: `/tools/simulator/screens/${id}.jpg` };
    },
  };
  // The clock as in Denmark, Germany and the Netherlands, whatever the browser's language.
  const toTime = win.Date.prototype.toLocaleTimeString;
  win.Date.prototype.toLocaleTimeString = function (_, options) {
    return toTime.call(this, 'en-GB', options);
  };
  win.onHomeyReady(homey);
  if (shot === 'list') {
    await new Promise((r) => setTimeout(r, 200));
    doc.querySelector('li[data-id="kitchen"] .row').click();
  }
}

main();
