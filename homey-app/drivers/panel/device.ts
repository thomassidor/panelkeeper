import Homey, { type Image } from 'homey';
import type PanelkeeperApp from '../../app.ts';
import type { ControllerClient, PanelInfo } from '../../lib/controller.ts';
import {
  batteryLow,
  brightnessPercent,
  capabilitiesFor,
  capabilityValues,
  configPatch,
  scheduleToKeep,
  settingsFromConfig,
  type Schedule,
  type Settings,
} from '../../lib/mapping.ts';
import { translated, translator } from '../../lib/i18n.ts';
import type { Panels } from '../../lib/panels.ts';

type Source = 'screen' | 'camera';

/** How many pictures from Flow actions stay; older ones are let go. */
const KEEP_PICTURES = 10;
/** How long the maintenance action lets people leave the kiosk, as on the admin page. */
const MAINTENANCE_MINUTES = 10;

/** A panel as the Panels widget shows it. */
export interface PanelSummary {
  /** Homey's id for the device. */
  id: string;
  name: string;
  /** Why it can't be used now (the message Homey shows), or null. */
  problem: string | null;
  /** When it was last heard from, if the problem is only that it is offline. */
  offlineSince: string | null;
  screenOn: boolean | null;
  brightness: number | null;
  battery: number | null;
  charging: boolean | null;
  /** Low enough to show it in red. */
  batteryLow: boolean;
  canShowScreen: boolean;
  canShowCamera: boolean;
  canTurnOff: boolean;
  canDim: boolean;
}

export default class PanelDevice extends Homey.Device {
  private panelId = '';
  private panels!: Panels;
  private work: Promise<void> = Promise.resolve();
  private readonly listening = new Set<string>();
  private readonly cameras = new Map<string, Image>();
  private readonly videos = new Set<string>();
  /** The pictures that Flow actions handed out, newest last. */
  private readonly taken: Image[] = [];
  private battery: number | null = null;
  /** While a screen woken by "Wake the screen" waits to be turned off again. */
  private waking: { seconds: number; timer: NodeJS.Timeout; seenOn: boolean } | null = null;
  /** Until the panel goes back to its own page, after "Show a page for a while". */
  private showTimer: NodeJS.Timeout | null = null;
  /** A minute; shorter in tests. */
  minuteMs = 60_000;
  private saving = false;
  /** How often settings were saved, to tell that a config read meanwhile may be an old one. */
  private saves = 0;
  private stopListening: () => void = () => undefined;

  override async onInit(): Promise<void> {
    this.panelId = (this.getData() as { id: string }).id;
    this.panels = (this.homey.app as unknown as PanelkeeperApp).panels;

    const onChange = (id: string | null) => {
      if (id === null || id === this.panelId) this.queue(() => this.update());
    };
    const onConfig = (id: string) => {
      if (id === this.panelId) this.queue(() => this.readSettings());
    };
    const onOnline = (id: string) => {
      if (id === this.panelId) this.trigger('came_online');
    };
    const onOffline = (id: string) => {
      if (id === this.panelId) this.trigger('went_offline');
    };
    const onRestarted = (id: string | null) => {
      if (id === null || id === this.panelId) this.forgetPeople();
    };
    const onEvent = (id: string, name: string, data: Record<string, unknown>, stale: boolean) => {
      if (id === this.panelId) this.onPanelEvent(name, data, stale);
    };
    const { panels } = this;
    panels.on('change', onChange).on('config', onConfig).on('event', onEvent);
    panels.on('online', onOnline).on('offline', onOffline).on('restarted', onRestarted);
    this.stopListening = () => {
      panels.off('change', onChange).off('config', onConfig).off('event', onEvent);
      panels.off('online', onOnline).off('offline', onOffline).off('restarted', onRestarted);
    };

    // Homey kept the motion alarm while the app was stopped, and a "gone" then was missed.
    this.forgetPeople();
    this.queue(() => this.dropBatteryAlarm());
    this.queue(() => this.update());
    this.queue(() => this.readSettings());
    await this.work;
  }

  override onUninit(): void {
    this.stopListening();
    this.stopWaking();
    this.clearShowTimer(); // the store keeps when to go back, for after a restart
  }

  override onDeleted(): void {
    this.onUninit();
    for (const image of this.taken.splice(0))
      image.unregister().catch((err: unknown) => this.error(err));
  }

  /** The same name in Panelkeeper, so the admin page and Homey agree. */
  override async onRenamed(name: string): Promise<void> {
    const trimmed = name.trim().slice(0, 64);
    if (!trimmed) return;
    try {
      await this.client.rename(this.panelId, trimmed);
    } catch (err) {
      this.error(err); // Homey renames it anyway; the controller keeps its name
    }
  }

  override async onSettings({
    newSettings,
    changedKeys,
  }: {
    oldSettings: Settings;
    newSettings: Settings;
    changedKeys: string[];
  }): Promise<void> {
    this.saving = true;
    this.saves++;
    try {
      const panel = this.panels.get(this.panelId);
      const config = await this.client.config(this.panelId);
      const kept = this.keptSchedule();
      const { patch, keep } = this.translating(() => ({
        patch: configPatch(newSettings, changedKeys, config, panel?.cameras, kept),
        keep: scheduleToKeep(newSettings, changedKeys, config, kept),
      }));
      // Before the panel's own schedule is emptied, so it can't be lost in between.
      if (keep) await this.setStoreValue('keptSchedule', keep);
      if (Object.keys(patch).length) await this.client.patchConfig(this.panelId, patch);
    } finally {
      this.saving = false;
    }
  }

  // ---------------------------------------------------------------- for Flow cards

  isOnline(): boolean {
    return this.panels.isOnline(this.panelId);
  }

  showsUrl(text: string): boolean {
    const url = this.panels.get(this.panelId)?.state?.kiosk?.url ?? '';
    return url.toLowerCase().includes(text.trim().toLowerCase());
  }

  isCharging(): boolean {
    return this.panels.get(this.panelId)?.state?.battery?.charging === true;
  }

  batteryBelow(percent: number): boolean {
    const level = this.panels.get(this.panelId)?.state?.battery?.level ?? null;
    return level !== null && level < percent;
  }

  async command(name: string, params: object = {}): Promise<void> {
    await this.client.command(this.panelId, name, params);
  }

  /** Shows a page; one shown "for a while" no longer goes back. */
  async showUrl(url: string, persist: boolean): Promise<void> {
    await this.command('kiosk.loadUrl', { url, persist });
    await this.stopShowing(); // not before: if it failed, the page for a while is still there
  }

  /**
   * Shows a page, and the panel's own page again after a while. When is kept in the device's
   * store, so it happens after a restart of the app too.
   */
  async showFor(url: string, minutes: number): Promise<void> {
    await this.showUrl(url, false);
    const until = Date.now() + minutes * this.minuteMs;
    await this.setStoreValue('showUntil', until);
    this.goBackAt(until);
  }

  async clearCache(): Promise<void> {
    await this.command('kiosk.clearCache');
    await this.command('kiosk.reload', { hard: true });
  }

  /**
   * Turns the screen on, and off again after a while if it was off: counted from the last touch,
   * and not at all if someone turns it off and on again meanwhile.
   */
  async wake(seconds: number): Promise<void> {
    const on = this.panels.get(this.panelId)?.state?.screen?.on;
    if (!this.waking && on !== false) {
      // On already, or not known to be off: it stays on.
      if (on !== true) await this.command('display.setPower', { on: true });
      return;
    }
    this.stopWaking();
    await this.command('display.setPower', { on: true });
    this.stopWaking(); // another Flow may have woken it meanwhile
    const seenOn = this.panels.get(this.panelId)?.state?.screen?.on === true;
    this.waking = { seconds, seenOn, timer: this.offIn(seconds) };
  }

  /** Whether a camera watches for people now (asks the controller, so it's never stale). */
  async detecting(): Promise<boolean> {
    return (await this.client.config(this.panelId)).detection?.cameraId != null;
  }

  /**
   * Watches for people with the front or rear camera, or stops ("off"), as the setting would; where
   * it runs and the screen waking stay as they are.
   */
  async watchFor(side: string): Promise<void> {
    const cameras = this.panels.get(this.panelId)?.cameras;
    const config = await this.client.config(this.panelId);
    const settings = { ...settingsFromConfig(config, cameras), detection_camera: side };
    await this.client.patchConfig(
      this.panelId,
      this.translating(() => configPatch(settings, ['detection_camera'], config, cameras)),
    );
  }

  /** A picture of its own for each Flow; only the newest few stay. */
  async takePicture(source: Source): Promise<Image> {
    const jpeg = await this.client.picture(this.panelId, source);
    const image = await this.homey.images.createImage();
    image.setStream((stream) => sendJpeg(stream, jpeg));
    this.taken.push(image);
    for (const old of this.taken.splice(0, Math.max(0, this.taken.length - KEEP_PICTURES)))
      old.unregister().catch((err: unknown) => this.error(err));
    return image;
  }

  // ---------------------------------------------------------------- for the Panels widget

  summary(): PanelSummary {
    const info = this.panels.get(this.panelId);
    const { screen, battery } = info?.state ?? {};
    const can = (c: string) => info?.capabilities.includes(c) ?? false;
    return {
      id: this.getId(),
      name: this.getName(),
      problem: this.panels.problem(this.panelId),
      offlineSince: this.panels.offlineSince(this.panelId),
      screenOn: screen?.on ?? null,
      brightness: screen?.brightness ?? null,
      battery: battery?.level ?? null,
      charging: battery?.charging ?? null,
      batteryLow: batteryLow(battery),
      canShowScreen: can('screen.capture'),
      canShowCamera: (info?.cameras.length ?? 0) > 0,
      canTurnOff: can('display.power'),
      canDim: can('display.brightness'),
    };
  }

  /** The screen or the first camera now, small enough for a widget, as a data: URL. */
  async widgetPicture(source: Source): Promise<string> {
    const problem = this.panels.problem(this.panelId);
    if (problem) throw new Error(problem);
    const camera = this.panels.get(this.panelId)?.cameras[0]?.id;
    if (source === 'camera' && !camera) throw new Error(this.homey.__('error.noCamera'));
    const jpeg = await this.client.picture(this.panelId, source, camera, 640);
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  }

  /** The screen on or off, as the Screen switch in Homey does. */
  async setScreen(on: boolean): Promise<void> {
    this.stopWaking();
    await this.command('display.setPower', { on });
  }

  /**
   * The brightness for now, or with `persist` for good. Dimming in Homey, the Flow card and the
   * widget all go through here, so a panel never gets one outside 0 to 100.
   */
  async setBrightness(percent: unknown, persist = false): Promise<void> {
    const value = this.translating(() => brightnessPercent(percent));
    await this.command('display.setBrightness', { value, persist });
  }

  // ---------------------------------------------------------------- keeping up with the panel

  private get client(): ControllerClient {
    return this.panels.requireClient();
  }

  /** Runs it, with a Translatable error in the user's language. */
  private translating<T>(run: () => T): T {
    try {
      return run();
    } catch (err) {
      throw translated(err, translator(this));
    }
  }

  /**
   * Panels paired with an older version have the battery alarm next to the level. Homey allows only
   * one of the two (docs/06-homey-app.md Decision 19).
   */
  private async dropBatteryAlarm(): Promise<void> {
    if (this.hasCapability('alarm_battery')) await this.removeCapability('alarm_battery');
  }

  /** One thing at a time, in order. */
  private queue(work: () => Promise<void>): void {
    this.work = this.work.then(work).catch((err: unknown) => this.error(err));
  }

  private async update(): Promise<void> {
    const problem = this.panels.problem(this.panelId);
    if (problem) await this.setUnavailable(problem);
    else if (!this.getAvailable()) await this.setAvailable();

    const panel = this.panels.get(this.panelId);
    if (!panel) return;
    // Added when the panel turns out to have them, never removed: that would break Flows.
    for (const c of capabilitiesFor(panel)) if (!this.hasCapability(c)) await this.addCapability(c);
    this.listen('onoff', (on: boolean) => this.setScreen(on));
    this.listen('dim', (dim: number) => this.setBrightness(dim * 100));
    this.listen('button.reload', () => this.command('kiosk.reload'));
    this.listen('button.own_page', async () => {
      await this.showOwnPage();
      await this.stopShowing();
    });
    this.listen('button.clear_cache', () => this.clearCache());
    this.listen('button.maintenance', () =>
      this.command('kiosk.maintenance', { minutes: MAINTENANCE_MINUTES }),
    );
    this.listen('button.reboot', () => this.command('device.reboot'));
    if (panel.capabilities.includes('screen.capture'))
      await this.showCamera('screen', this.homey.__('camera.screen'), 'screen');
    for (const { id, label } of panel.cameras) {
      const title = panel.cameras.length === 1 ? this.homey.__('camera.camera') : label;
      // Homey lists every picture and video, so a camera with both would be there twice; and
      // a picture can't be taken away, so one that is there stays until the app restarts.
      if (panel.video && !this.cameras.has(`camera-${id}`))
        await this.showVideo(`camera-${id}`, title, id);
      else if (!this.videos.has(`camera-${id}`))
        await this.showCamera(`camera-${id}`, title, 'camera', id);
    }

    if (problem) return;
    this.followScreen(panel.state?.screen?.on);
    const until: unknown = this.getStoreValue('showUntil');
    if (!this.showTimer && typeof until === 'number') this.goBackAt(until);
    const values = capabilityValues(panel.state);
    if (await this.updateFailed(panel)) values.alarm_generic = true;
    for (const [c, value] of Object.entries(values)) {
      if (value !== null && this.hasCapability(c) && this.getCapabilityValue(c) !== value)
        await this.setCapabilityValue(c, value);
    }
    const level = panel.state?.battery?.level ?? null;
    const previous = this.battery;
    this.battery = level;
    if (level !== null && previous !== null && level < previous)
      this.trigger('battery_below', { level }, { previous, level });
  }

  private listen<T>(capability: string, listener: (value: T) => Promise<void>): void {
    if (this.listening.has(capability) || !this.hasCapability(capability)) return;
    this.listening.add(capability);
    this.registerCapabilityListener(capability, listener);
  }

  /** Shows a picture on the device, taken each time someone looks at it. */
  private async showCamera(id: string, title: string, source: Source, cameraId?: string) {
    if (this.cameras.has(id)) return;
    const image = await this.homey.images.createImage();
    image.setStream(async (stream) =>
      sendJpeg(stream, await this.client.picture(this.panelId, source, cameraId)),
    );
    await this.setCameraImage(id, title, image);
    this.cameras.set(id, image);
  }

  /** Shows a camera live. */
  private async showVideo(id: string, title: string, cameraId: string) {
    if (this.videos.has(id)) return;
    const video = await this.homey.videos.createVideoRTSP();
    video.registerVideoUrlListener(async () => ({
      url: await this.client.video(this.panelId, cameraId),
    }));
    await this.setCameraVideo(id, title, video);
    this.videos.add(id);
  }

  /** The brightness schedule from when "Dim at night" was turned off, for turning it on again. */
  private keptSchedule(): Schedule {
    return (this.getStoreValue('keptSchedule') as Schedule | null) ?? [];
  }

  private async readSettings(): Promise<void> {
    if (this.saving || !this.panels.get(this.panelId)) return;
    const { saves } = this;
    const config = await this.client.config(this.panelId);
    if (saves !== this.saves) return;
    const kept = this.keptSchedule();
    // The panel has a schedule again, so that is the one to turn off and on from now on.
    if (kept.length && config.display.schedule.length) await this.unsetStoreValue('keptSchedule');
    const now = this.getSettings() as Settings;
    const cameras = this.panels.get(this.panelId)?.cameras;
    const changed = Object.entries(settingsFromConfig(config, cameras, kept)).filter(
      ([key, value]) => now[key] !== value,
    );
    if (changed.length) await this.setSettings(Object.fromEntries(changed));
  }

  /** A `stale` event changes what Homey shows, but starts no Flow. */
  private onPanelEvent(name: string, data: Record<string, unknown>, stale: boolean): void {
    const trigger = (id: string, tokens?: object) => {
      if (!stale) this.trigger(id, tokens);
    };
    if (name === 'touch') {
      trigger('touched');
      if (!stale && this.waking) {
        // Someone is using it: the screen stays on for as long again.
        clearTimeout(this.waking.timer);
        this.waking.timer = this.offIn(this.waking.seconds);
      }
    } else if (name === 'kiosk.error')
      trigger('page_failed', { error: text(data.message), url: text(data.url) });
    else if (name === 'person') this.onPerson(data, trigger);
    else if (name === 'kiosk.loaded') {
      trigger('page_loaded', { url: text(data.url), title: text(data.title) });
      this.cameras
        .get('screen')
        ?.update()
        .catch((err: unknown) => this.error(err));
    } else if (name === 'agent.updateFailed') {
      const version = this.panels.get(this.panelId)?.agentVersion ?? null;
      trigger('update_failed', { version: text(data.version), error: text(data.error) });
      this.queue(async () => {
        await this.setStoreValue('updateFailed', { version });
        await this.update();
      });
    } else if (name === 'agent.updating') {
      this.queue(async () => {
        await this.unsetStoreValue('updateFailed');
        await this.update();
      });
    }
  }

  /** Someone came or left: the motion sensor follows, and a sighting starts Flows. */
  private onPerson(data: Record<string, unknown>, trigger: (id: string, tokens: object) => void) {
    const present = data.present === true;
    if (this.hasCapability('alarm_motion'))
      this.setCapabilityValue('alarm_motion', present).catch((err: unknown) => this.error(err));
    const cameras = this.panels.get(this.panelId)?.cameras ?? [];
    const camera = cameras.find((c) => c.id === data.cameraId)?.label ?? text(data.cameraId);
    if (!present) return trigger('person_left', { camera });
    const score = typeof data.score === 'number' ? Math.round(data.score * 100) : 0;
    trigger('person_seen', { camera, score });
  }

  /**
   * The panel or the controller restarted, and with it the person detection, so a "gone" may have
   * been lost. Someone still there is seen again in the first picture after the restart.
   */
  private forgetPeople(): void {
    if (!this.hasCapability('alarm_motion') || this.getCapabilityValue('alarm_motion') !== true)
      return;
    this.setCapabilityValue('alarm_motion', false).catch((err: unknown) => this.error(err));
  }

  private trigger(id: string, tokens: object = {}, state: object = {}): void {
    this.homey.flow
      .getDeviceTriggerCard(id)
      .trigger(this, { ...tokens }, { ...state })
      .catch((err: unknown) => this.error(err));
  }

  private async showOwnPage(): Promise<void> {
    const { url } = (await this.client.config(this.panelId)).kiosk;
    if (url) await this.command('kiosk.loadUrl', { url });
  }

  /** Goes back to the panel's own page at `at` (ms since 1970), or now if that has passed. */
  private goBackAt(at: number): void {
    this.clearShowTimer();
    // `showTimer` stays set while it goes back, so `update` doesn't start it a second time.
    this.showTimer = setTimeout(() => void this.goBack(), Math.max(0, at - Date.now()));
  }

  private async goBack(): Promise<void> {
    const timer = this.showTimer;
    let error: unknown = null;
    try {
      await this.showOwnPage();
    } catch (err) {
      error = err;
      this.error(err);
    }
    if (this.showTimer !== timer) return; // another page was shown, or the app stopped
    if (error) this.goBackAt(Date.now() + this.minuteMs);
    else await this.stopShowing();
  }

  /** Forgets going back to the panel's own page. */
  private async stopShowing(): Promise<void> {
    this.clearShowTimer();
    if (this.getStoreValue('showUntil') !== null) await this.unsetStoreValue('showUntil');
  }

  private clearShowTimer(): void {
    if (this.showTimer) clearTimeout(this.showTimer);
    this.showTimer = null;
  }

  /**
   * Whether an update failed since the last one that worked or was tried: kept in the device's
   * store with the version the panel had then, so it lasts through restarts of the app.
   */
  private async updateFailed(panel: PanelInfo): Promise<boolean> {
    const failed = this.getStoreValue('updateFailed') as { version: string | null } | null;
    if (!failed) return false;
    if (panel.agentVersion == null || panel.agentVersion === failed.version) return true;
    await this.unsetStoreValue('updateFailed'); // it has another version now: one worked
    return false;
  }

  /** Turns the screen off in so many seconds, ending the waking. */
  private offIn(seconds: number): NodeJS.Timeout {
    return setTimeout(() => {
      this.waking = null;
      this.command('display.setPower', { on: false }).catch((err: unknown) => this.error(err));
    }, seconds * 1000);
  }

  /**
   * While the screen is woken: once it has been on, turned off by someone else means the screen
   * is theirs again, so it isn't turned off later.
   */
  private followScreen(on: boolean | null | undefined): void {
    if (!this.waking) return;
    if (on === true) this.waking.seenOn = true;
    else if (on === false && this.waking.seenOn) this.stopWaking();
  }

  private stopWaking(): void {
    if (this.waking) clearTimeout(this.waking.timer);
    this.waking = null;
  }
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function sendJpeg(stream: NodeJS.WritableStream, jpeg: Buffer): void {
  Object.assign(stream, {
    contentType: 'image/jpeg',
    contentLength: jpeg.length,
    filename: 'panel.jpg',
  });
  stream.end(jpeg);
}
