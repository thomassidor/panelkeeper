import { readFileSync, writeFileSync } from 'node:fs';
import type { Credentials } from './fake-agent.ts';

/**
 * Persists simulated device credentials between runs, so restarting the simulator reconnects
 * the same devices instead of enrolling new ones. Keyed by controller URL and device index.
 */
export class CredentialsStore {
  private data: Record<string, Credentials>;
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
    try {
      this.data = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Credentials>;
    } catch {
      this.data = {};
    }
  }

  private key(controllerUrl: string, index: number): string {
    return `${new URL(controllerUrl).origin}#${index}`;
  }

  get(controllerUrl: string, index: number): Credentials | undefined {
    return this.data[this.key(controllerUrl, index)];
  }

  set(controllerUrl: string, index: number, creds: Credentials): void {
    this.data[this.key(controllerUrl, index)] = creds;
    writeFileSync(this.path, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
  }

  delete(controllerUrl: string, index: number): void {
    delete this.data[this.key(controllerUrl, index)];
    writeFileSync(this.path, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
  }
}
