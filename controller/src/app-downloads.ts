import type { ServerResponse } from 'node:http';

/** How far a tablet got with fetching the Android app: `broken` if the connection ended early. */
export interface AppDownload {
  status: 'running' | 'done' | 'broken';
  /** When it got there. */
  at: string;
}

/**
 * Which setup codes had their tablet fetch the Android app, and how that went. It is the only sign
 * of life during QR setup, as the app isn't there yet to say anything (03-controller.md Decision
 * 44). Kept in memory: a restart forgets it.
 */
export class AppDownloads {
  private readonly downloads = new Map<string, AppDownload>();

  /** Follows one answer until it ends. A tablet that goes on after a break is a new one. */
  follow(tokenId: string, res: ServerResponse): void {
    const running = entry('running');
    this.downloads.set(tokenId, running);
    res.once('close', () => {
      // Unless the tablet has asked again meanwhile.
      if (this.downloads.get(tokenId) === running)
        this.downloads.set(tokenId, entry(res.writableFinished ? 'done' : 'broken'));
    });
  }

  /** The last one with this setup code, or null. */
  get(tokenId: string): AppDownload | null {
    return this.downloads.get(tokenId) ?? null;
  }
}

const entry = (status: AppDownload['status']): AppDownload => ({
  status,
  at: new Date().toISOString(),
});
