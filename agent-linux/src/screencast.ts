import { CdpClient } from './cdp.ts';

export interface ScreencastOptions {
  /** DevTools endpoint of the kiosk browser. */
  endpoint: string;
  maxWidth: number;
  quality: number;
}

/**
 * Pictures of the kiosk come from `Page.startScreencast`, never from `Page.captureScreenshot`
 * with a scale: Chrome scales a screenshot by resizing the page on the real display, so the
 * tablet visibly flickers (docs/04-agent-linux.md, Decision 5).
 *
 * Every screencast gets a DevTools connection of its own, so several can run at different sizes.
 */
async function openScreencast(
  opts: ScreencastOptions,
  onFrame: (jpeg: Buffer, ack: () => void) => void,
): Promise<CdpClient> {
  const cdp = new CdpClient(opts.endpoint);
  await cdp.connect();
  cdp.on('Page.screencastFrame', (p: { data: string; sessionId: number }) =>
    onFrame(Buffer.from(p.data, 'base64'), () => {
      cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined);
    }),
  );
  try {
    await cdp.send('Page.enable');
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: opts.quality,
      maxWidth: opts.maxWidth,
      maxHeight: 8192,
    });
  } catch (err) {
    cdp.close();
    throw err;
  }
  return cdp;
}

/** One JPEG of what the kiosk shows. A screencast sends a first frame at once. */
export async function captureScreen(opts: ScreencastOptions, timeoutMs = 5000): Promise<Buffer> {
  let cdp: CdpClient | null = null;
  let timer: NodeJS.Timeout | undefined;
  try {
    let gotFrame!: (jpeg: Buffer) => void;
    const frame = new Promise<Buffer>((resolve) => (gotFrame = resolve));
    cdp = await openScreencast(opts, (jpeg) => gotFrame(jpeg));
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the kiosk browser sent no picture')), timeoutMs);
    });
    return await Promise.race([frame, timeout]);
  } finally {
    clearTimeout(timer);
    cdp?.close();
  }
}

/** A still page sends no new frames; repeat the last one this often so that viewers see it. */
const REPEAT_MS = 1000;
const RECONNECT_MS = 1000;

/** Streams what the kiosk shows, at most `fps` frames a second, until the result is called. */
export function streamScreen(
  opts: ScreencastOptions & { fps: number },
  onFrame: (jpeg: Buffer, capturedAt: number) => void,
): () => void {
  let stopped = false;
  let cdp: CdpClient | null = null;
  let retry: NodeJS.Timeout | null = null;
  let fresh: { jpeg: Buffer; ack: () => void } | null = null;
  let last: Buffer | null = null;
  let sentAt = 0;

  const reconnect = () => {
    cdp = null;
    fresh = last = null;
    if (!stopped) retry = setTimeout(connect, RECONNECT_MS);
  };
  const connect = () => {
    openScreencast(opts, (jpeg, ack) => {
      fresh?.ack();
      fresh = { jpeg, ack };
    }).then((c) => {
      if (stopped) return c.close();
      if (!c.connected) return reconnect();
      cdp = c;
      c.on('close', reconnect);
    }, reconnect); // Chrome restarting: keep trying until it's back
  };
  // Chrome holds back new frames until the earlier ones are acknowledged, so acknowledging at
  // the requested rate keeps it from encoding frames nobody sees.
  const timer = setInterval(
    () => {
      if (!cdp) return;
      const now = Date.now();
      if (fresh) {
        last = fresh.jpeg;
        fresh.ack();
        fresh = null;
      } else if (!last || now - sentAt < REPEAT_MS) {
        return;
      }
      sentAt = now;
      onFrame(last, now);
    },
    Math.round(1000 / opts.fps),
  );
  connect();

  return () => {
    stopped = true;
    clearInterval(timer);
    if (retry) clearTimeout(retry);
    cdp?.close();
  };
}
