// Stands in for the `homey` module in tests (vitest.config.ts): just what the app uses of it.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { Writable } from 'node:stream';

type Run = (args: Record<string, unknown>, state?: Record<string, unknown>) => unknown;

export class FakeImage {
  updates = 0;
  unregistered = false;
  private source: (s: Writable) => unknown = () => undefined;
  setStream(source: (s: Writable) => unknown): void {
    this.source = source;
  }
  update(): Promise<void> {
    this.updates += 1;
    return Promise.resolve();
  }
  unregister(): Promise<void> {
    this.unregistered = true;
    return Promise.resolve();
  }
  write(s: Writable): unknown {
    return this.source(s);
  }
}

export class FakeVideo {
  /** What Homey does when someone starts to watch. */
  watch: () => Promise<{ url: string }> = () => Promise.reject(new Error('no listener'));
  registerVideoUrlListener(listener: () => Promise<{ url: string }>): this {
    this.watch = listener;
    return this;
  }
}

class FakeSettings extends EventEmitter {
  private readonly values = new Map<string, unknown>();
  get(key: string): unknown {
    return this.values.get(key) ?? null;
  }
  set(key: string, value: unknown): void {
    this.values.set(key, value);
    this.emit('set', key);
  }
}

const english = JSON.parse(
  readFileSync(new URL('../locales/en.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

/** Homey's `__` in English: `key` is a path in locales/en.json, `__tag__`s filled in. */
export function translate(key: string, tags: Record<string, unknown> = {}): string {
  const text = key
    .split('.')
    .reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], english);
  if (typeof text !== 'string') throw new Error(`no English text for ${key}`);
  return text.replace(/__(\w+)__/g, (_, tag: string) => String(tags[tag]));
}

export class FakeHomey {
  app: unknown;
  readonly __ = translate;
  readonly devices: Device[] = [];
  readonly runs = new Map<string, Run>();
  readonly triggered: { id: string; device: unknown; tokens: unknown; state: unknown }[] = [];
  readonly images = { createImage: () => Promise.resolve(new FakeImage()) };
  readonly videos = { createVideoRTSP: () => Promise.resolve(new FakeVideo()) };
  readonly settings = new FakeSettings();
  /** Realtime events the app sent to its settings page and widgets. */
  readonly realtime: { event: string; data: unknown }[] = [];
  readonly api = {
    realtime: (event: string, data?: unknown) => {
      this.realtime.push({ event, data });
      return Promise.resolve();
    },
  };
  readonly drivers = { getDriver: () => ({ getDevices: () => this.devices }) };
  readonly flow = {
    getActionCard: (id: string) => this.card(id),
    getConditionCard: (id: string) => this.card(id),
    getDeviceTriggerCard: (id: string) => ({
      ...this.card(id),
      trigger: (device: unknown, tokens?: unknown, state?: unknown) => {
        this.triggered.push({ id, device, tokens, state });
        return Promise.resolve();
      },
    }),
  };
  private card(id: string) {
    return { registerRunListener: (run: Run) => void this.runs.set(id, run) };
  }
  run(id: string, args: Record<string, unknown>, state?: Record<string, unknown>): unknown {
    const run = this.runs.get(id);
    if (!run) throw new Error(`no listener for ${id}`);
    return run(args, state);
  }
}

class Base {
  homey!: FakeHomey;
  errors: unknown[] = [];
  log(): void {}
  error(...args: unknown[]): void {
    this.errors.push(args);
  }
}

class App extends Base {}

class Driver extends Base {
  getDevices(): Device[] {
    return this.homey.devices;
  }
}

let deviceCount = 0;

class Device extends Base {
  driver!: Driver;
  /** Homey's own id for the device, as a widget's device picker gives it. */
  id = `homey-device-${++deviceCount}`;
  name = '';
  data: { id: string } = { id: '' };
  values = new Map<string, unknown>();
  capabilities: string[] = [];
  settings: Record<string, unknown> = {};
  store: Record<string, unknown> = {};
  unavailable: string | null = null;
  pictures = new Map<string, FakeImage>();
  liveVideos = new Map<string, FakeVideo>();
  readonly handlers = new Map<string, (value: unknown) => unknown>();

  getData() {
    return this.data;
  }
  getId() {
    return this.id;
  }
  getName() {
    return this.name;
  }
  getCapabilities() {
    return this.capabilities;
  }
  hasCapability(id: string) {
    return this.capabilities.includes(id);
  }
  addCapability(id: string) {
    this.capabilities.push(id);
    return Promise.resolve();
  }
  getCapabilityValue(id: string) {
    return this.values.get(id) ?? null;
  }
  setCapabilityValue(id: string, value: unknown) {
    if (!this.hasCapability(id)) return Promise.reject(new Error(`Invalid Capability: ${id}`));
    this.values.set(id, value);
    return Promise.resolve();
  }
  registerCapabilityListener(id: string, listener: (value: unknown) => unknown) {
    if (this.handlers.has(id)) throw new Error(`${id} already has a listener`);
    this.handlers.set(id, listener);
  }
  /** What Homey does when someone uses a capability. */
  use(id: string, value: unknown): unknown {
    return this.handlers.get(id)!(value);
  }
  getSettings() {
    return this.settings;
  }
  getStoreValue(key: string) {
    return this.store[key] ?? null;
  }
  setStoreValue(key: string, value: unknown) {
    this.store[key] = value;
    return Promise.resolve();
  }
  unsetStoreValue(key: string) {
    delete this.store[key];
    return Promise.resolve();
  }
  setSettings(s: Record<string, unknown>) {
    Object.assign(this.settings, s);
    return Promise.resolve();
  }
  getAvailable() {
    return this.unavailable === null;
  }
  setAvailable() {
    this.unavailable = null;
    return Promise.resolve();
  }
  setUnavailable(message: string) {
    this.unavailable = message;
    return Promise.resolve();
  }
  setCameraVideo(id: string, _title: string, video: FakeVideo) {
    this.liveVideos.set(id, video);
    return Promise.resolve();
  }
  setCameraImage(id: string, _title: string, image: FakeImage) {
    this.pictures.set(id, image);
    return Promise.resolve();
  }
}

export default { App, Driver, Device };
