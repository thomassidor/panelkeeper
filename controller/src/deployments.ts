import type { AgentHub, Logger } from './hub.ts';
import { HttpError } from './errors.ts';
import type { EventBus } from './events.ts';
import type { Settings } from './settings.ts';
import { isOpen, type DeploymentRow, type DeploymentStatus, type Store } from './store.ts';

/**
 * Whether `candidate` is an older release than `current`, by their `major.minor.patch`. Versions
 * that don't start with one, or that differ only in what follows it (a build), aren't older.
 */
export function isOlderVersion(candidate: string, current: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/**
 * Sends updates to devices (docs/02-protocol.md §7). A deployment is `pending` until its device
 * is online, `sent` while the device installs it, and ends as `done`, `failed` or `cancelled`.
 * The version in a device's `hello` is what proves it worked.
 */
export class Deployments {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly hub: AgentHub;
  private readonly settings: Settings;
  private readonly log: Logger;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Deployments whose device said it got the command (`agent.updating`). */
  private readonly received = new Set<string>();
  private readonly unsubscribe: () => void;

  constructor(store: Store, bus: EventBus, hub: AgentHub, settings: Settings, log: Logger) {
    this.store = store;
    this.bus = bus;
    this.hub = hub;
    this.settings = settings;
    this.log = log;
    hub.on('online', (deviceId: string) => this.onOnline(deviceId));
    this.unsubscribe = bus.subscribe((e) => {
      if (e.event.type !== 'device.event') return;
      this.onDeviceEvent(e.event.deviceId, e.event.data.event, e.event.data.data);
    });
    for (const d of store.openDeployments()) {
      if (store.getDevice(d.deviceId)?.revokedAt) this.removed(d.deviceId);
      else if (d.status === 'sent') this.watch(d.id);
    }
  }

  close(): void {
    this.unsubscribe();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** Deploys an artifact to each device; sends it now to those online. */
  create(artifactId: string, deviceIds: string[]): DeploymentRow[] {
    for (const id of deviceIds) {
      if (this.store.latestDeployment(id)?.status === 'sent') {
        const name = this.store.getDevice(id)!.name;
        throw new HttpError(409, 'busy', `${name} is already installing an update`);
      }
    }
    const rows = deviceIds.map((deviceId) => {
      const waiting = this.store.latestDeployment(deviceId);
      if (waiting?.status === 'pending') this.set(waiting.id, 'cancelled');
      return this.store.insertDeployment(artifactId, deviceId);
    });
    for (const d of rows) {
      this.publish(d);
      this.start(d);
    }
    return rows.map((d) => this.store.getDeployment(d.id)!);
  }

  cancel(d: DeploymentRow): void {
    if (d.status !== 'pending')
      throw new HttpError(409, 'not_pending', 'only a waiting deployment can be cancelled');
    this.set(d.id, 'cancelled');
  }

  /** The device was removed: whatever it still had to install isn't coming. */
  removed(deviceId: string): void {
    for (const d of this.store.openDeployments()) {
      if (d.deviceId !== deviceId) continue;
      if (d.status === 'pending') this.set(d.id, 'cancelled');
      else this.fail(d.id, 'the panel was removed');
    }
  }

  private onOnline(deviceId: string): void {
    const d = this.store.latestDeployment(deviceId);
    if (!d) return;
    if (d.status === 'pending') return this.start(d);
    // `failed` too: it may have given up on a device that was only slow to come back.
    if ((d.status === 'sent' || d.status === 'failed') && this.hasVersion(d))
      this.set(d.id, 'done');
  }

  private onDeviceEvent(deviceId: string, event: string, data: unknown): void {
    if (event !== 'agent.updating' && event !== 'agent.updateFailed') return;
    const { version, error } = (data ?? {}) as { version?: unknown; error?: unknown };
    const d = this.store.latestDeployment(deviceId);
    if (!d || d.version !== version) return;
    if (event === 'agent.updating') {
      if (d.status === 'sent') this.received.add(d.id);
      return;
    }
    // `done` too: a version can connect and still be taken back, e.g. if its kiosk won't start.
    if (d.status === 'sent' || d.status === 'done')
      this.set(d.id, 'failed', typeof error === 'string' ? error : 'the update failed');
  }

  private hasVersion(d: DeploymentRow): boolean {
    return this.store.getDevice(d.deviceId)?.agentVersion === d.version;
  }

  private start(d: DeploymentRow): void {
    if (!this.hub.isOnline(d.deviceId)) return;
    if (this.hasVersion(d)) return this.set(d.id, 'done');
    void this.send(d);
  }

  private async send(d: DeploymentRow): Promise<void> {
    const artifact = this.store.getArtifact(d.artifactId);
    if (!artifact) return this.set(d.id, 'failed', 'the update was deleted');
    this.received.delete(d.id);
    this.set(d.id, 'sent');
    this.watch(d.id);
    try {
      const outcome = await this.hub.command(
        d.deviceId,
        'agent.update',
        {
          version: artifact.version,
          url: `${this.settings.publicUrl}/agent/artifacts/${artifact.id}/${artifact.filename}`,
          sha256: artifact.sha256,
          signature: artifact.signature,
        },
        { actor: 'controller', timeoutMs: this.settings.timing.updateTimeoutMs },
      );
      if (!outcome.ok) this.fail(d.id, outcome.error.message);
    } catch (err) {
      const code = err instanceof HttpError ? err.code : '';
      if (code === 'device_offline') {
        // Either it never got the command, or it did and is restarting into the new version.
        if (!this.received.has(d.id) && this.store.getDeployment(d.id)?.status === 'sent') {
          this.set(d.id, 'pending');
          this.onOnline(d.deviceId); // it may already be back
        }
      } else if (code === 'not_supported') {
        this.fail(d.id, 'the software on this tablet can’t update itself');
      } else if (code !== 'shutting_down' && code !== 'timeout') {
        this.log.warn({ deployment: d.id, err: String(err) }, 'deployment failed');
        this.fail(d.id, err instanceof Error ? err.message : String(err));
      }
    }
  }

  /** Gives up on a deployment if its device doesn't come back. */
  private watch(id: string): void {
    this.unwatch(id);
    const timer = setTimeout(
      () => this.fail(id, 'the tablet didn’t report back in time'),
      this.settings.timing.updateTimeoutMs,
    );
    this.timers.set(id, timer);
  }

  private unwatch(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  private fail(id: string, error: string): void {
    if (this.store.getDeployment(id)?.status === 'sent') this.set(id, 'failed', error);
  }

  private set(id: string, status: DeploymentStatus, error: string | null = null): void {
    if (status !== 'sent') this.unwatch(id);
    this.store.updateDeployment(id, status, error);
    const d = this.store.getDeployment(id)!;
    if (!isOpen(status)) {
      this.received.delete(id);
      this.store.audit({
        actor: 'controller',
        deviceId: d.deviceId,
        action: `deployment.${status}`,
        params: { version: d.version, ...(error ? { error } : {}) },
      });
    }
    this.publish(d);
  }

  private publish(d: DeploymentRow): void {
    const { id, version, status, error } = d;
    this.bus.publish({
      type: 'deployment',
      deviceId: d.deviceId,
      data: { id, version, status, error },
    });
  }
}
