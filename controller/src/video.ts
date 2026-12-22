import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { BlockList, createServer, isIPv4, type AddressInfo, type Socket } from 'node:net';
import {
  Packetizer,
  parametersOf,
  sdpAttributes,
  splitNals,
  startsKeyframe,
  type Parameters,
} from './h264.ts';
import type { Logger } from './hub.ts';
import type { MediaRelay } from './media.ts';
import type { Settings } from './settings.ts';
import type { Store } from './store.ts';

const FPS = 10;
/** The most there is (protocol §5): the tablet's encoder doesn't mind. */
const TABLET_FPS = 15;
/** More at once would be too much for a small server, such as a NAS. */
const MAX_ENCODERS = 4;
const MAX_CONNECTIONS = 32;
/** How long an address can be used to start watching. */
const TICKET_MS = 3_600_000;
/** How long a connection may take to start playing. */
const SETUP_MS = 30_000;
const MAX_REQUEST = 16 * 1024;
/** A viewer this far behind is disconnected. */
const MAX_BACKLOG = 4 * 1024 * 1024;
const MAX_FRAME_BACKLOG = 512 * 1024;

interface Ticket {
  deviceId: string;
  cameraId: string;
  actor: string;
  expires: number;
}

/**
 * Live camera video for Homey: an RTSP server, over TCP only. The H.264 comes from the tablet
 * itself if it can encode, or else from ffmpeg here, fed with the camera's JPEGs. A camera is on
 * only while someone watches, and all its viewers share it. The address to watch at, from
 * `url()`, contains a random ticket in place of a login.
 */
export class VideoServer {
  private readonly tickets = new Map<string, Ticket>();
  private readonly feeds = new Map<string, Feed>();
  /** How many cameras are encoded here. */
  private encoding = 0;
  private readonly sockets = new Set<Socket>();
  private readonly relay: MediaRelay;
  private readonly store: Store;
  private readonly settings: Settings;
  private readonly log: Logger;
  private readonly server = createServer((socket) => this.accept(socket));
  /** Who may connect (PK_RTSP_ALLOW); null: anyone. */
  private readonly allowed: BlockList | null = null;

  constructor(relay: MediaRelay, store: Store, settings: Settings, log: Logger) {
    this.relay = relay;
    this.store = store;
    this.settings = settings;
    this.log = log;
    this.server.maxConnections = MAX_CONNECTIONS;
    if (settings.rtspAllow.length) {
      this.allowed = new BlockList();
      for (const entry of settings.rtspAllow) {
        const [address, bits] = entry.split('/') as [string, string | undefined];
        const family = isIPv4(address) ? 'ipv4' : 'ipv6';
        if (bits === undefined) this.allowed.addAddress(address, family);
        else this.allowed.addSubnet(address, Number(bits), family);
      }
    }
  }

  /** The port it listens on. */
  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  /** Whether `address` may connect: anyone, unless PK_RTSP_ALLOW lists who may. */
  private allows(address: string | undefined): boolean {
    if (!this.allowed) return true;
    if (!address) return false;
    // An IPv4 client of a server listening on "::" shows as ::ffff:192.0.2.1.
    const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
    if (v4) return this.allowed.check(v4, 'ipv4');
    return this.allowed.check(address, isIPv4(address) ? 'ipv4' : 'ipv6');
  }

  async listen(): Promise<void> {
    this.server.listen(this.settings.rtspPort!, this.settings.host);
    await once(this.server, 'listening'); // rejects on `error`
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    for (const f of this.feeds.values()) f.stop();
    if (this.server.listening) await new Promise((done) => this.server.close(done));
  }

  /** An address at which this camera can be watched. */
  url(deviceId: string, cameraId: string, actor: string): string {
    const now = Date.now();
    for (const [id, t] of this.tickets) if (t.expires < now) this.tickets.delete(id);
    const id = randomBytes(32).toString('base64url');
    this.tickets.set(id, { deviceId, cameraId, actor, expires: now + TICKET_MS });
    return `rtsp://${new URL(this.settings.publicUrl).hostname}:${this.port}/${id}`;
  }

  private ticket(id: string): Ticket | null {
    const t = this.tickets.get(id);
    return t && t.expires > Date.now() ? t : null;
  }

  private feed(t: Ticket): Feed {
    const key = `${t.deviceId}/${t.cameraId}`;
    let feed = this.feeds.get(key);
    if (!feed) {
      const created = new Feed(
        (sink) => this.open(t, sink),
        () => {
          if (this.feeds.get(key) === created) this.feeds.delete(key);
        },
      );
      this.feeds.set(key, created);
      feed = created;
    }
    return feed;
  }

  private async open(t: Ticket, sink: Sink): Promise<Source> {
    const wanted = this.store.getConfig(t.deviceId)?.config.video?.encoder ?? 'auto';
    const able = this.store.getDevice(t.deviceId)?.capabilities.includes('camera.h264') ?? false;
    if (wanted === 'tablet' && !able) throw new Error('this tablet can’t encode video');
    if (able && wanted !== 'controller') {
      try {
        return await fromTablet(this.relay, t, sink, this.settings.timing.videoStallMs);
      } catch (err) {
        if (wanted === 'tablet' || sink.signal.aborted) throw err;
        this.log.warn(
          { deviceId: t.deviceId, err: String(err) },
          'the tablet didn’t encode its video; doing it here',
        );
      }
    }
    if (this.encoding >= MAX_ENCODERS) throw new Error('too many cameras are being encoded');
    this.encoding += 1;
    const done = () => (this.encoding -= 1);
    try {
      const source = await fromController(this.relay, t, sink);
      const stop = () => {
        source.stop();
        done();
      };
      return { sdp: source.sdp, stop };
    } catch (err) {
      done();
      throw err;
    }
  }

  private accept(socket: Socket): void {
    if (!this.allows(socket.remoteAddress)) {
      this.log.warn(
        { address: socket.remoteAddress },
        'RTSP connection refused: not in PK_RTSP_ALLOW',
      );
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    const setupTimer = setTimeout(() => socket.destroy(), SETUP_MS);
    const session = randomBytes(8).toString('hex');
    const viewer: Viewer = { socket, channel: 0, playing: false, synced: false };
    let feed: Feed | null = null;
    let ticketId = '';
    let isSetUp = false;
    let buf: Buffer = Buffer.alloc(0);
    let work = Promise.resolve();

    socket.on('error', () => undefined); // `close` follows
    socket.on('close', () => {
      clearTimeout(setupTimer);
      this.sockets.delete(socket);
      feed?.leave(viewer);
    });

    const answer = (status: string, cseq: string, headers: string[] = [], body = '') => {
      if (socket.destroyed) return;
      const length = body ? [`Content-Length: ${Buffer.byteLength(body)}`] : [];
      const lines = [`RTSP/1.0 ${status}`, `CSeq: ${cseq}`, ...headers, ...length];
      socket.write(lines.join('\r\n') + '\r\n\r\n' + body);
    };

    const handle = async (r: RtspRequest): Promise<void> => {
      const reply = (status: string, headers?: string[], body?: string) =>
        answer(status, r.cseq, headers, body);
      const id = pathOf(r.url).split('/')[1] ?? '';
      switch (r.method) {
        case 'OPTIONS':
          return reply('200 OK', [
            'Public: OPTIONS, DESCRIBE, SETUP, PLAY, GET_PARAMETER, SET_PARAMETER, TEARDOWN',
          ]);
        case 'DESCRIBE': {
          const t = this.ticket(id);
          if (!t || (feed && id !== ticketId)) return reply('404 Not Found');
          let sdp: string;
          try {
            feed ??= this.feed(t);
            ticketId = id;
            sdp = await feed.join(viewer);
          } catch (err) {
            this.log.warn({ deviceId: t.deviceId, err: String(err) }, 'no live video');
            feed?.leave(viewer);
            feed = null;
            return reply('503 Service Unavailable');
          }
          const base = r.url.replace(/\/*$/, '/');
          const headers = [`Content-Base: ${base}`, 'Content-Type: application/sdp'];
          return reply('200 OK', headers, sdp);
        }
        case 'SETUP': {
          const transport = r.headers.get('transport') ?? '';
          if (!/RTP\/AVP\/TCP/i.test(transport)) return reply('461 Unsupported Transport');
          if (!feed || id !== ticketId) return reply('455 Method Not Valid in This State');
          const channel = Number(/interleaved=(\d+)/i.exec(transport)?.[1] ?? 0);
          if (channel > 254) return reply('461 Unsupported Transport');
          viewer.channel = channel;
          isSetUp = true;
          return reply('200 OK', [
            `Transport: RTP/AVP/TCP;unicast;interleaved=${channel}-${channel + 1}`,
            `Session: ${session}`,
          ]);
        }
        case 'PLAY':
          if (!isSetUp) return reply('455 Method Not Valid in This State');
          clearTimeout(setupTimer);
          reply('200 OK', [`Session: ${session}`]);
          viewer.playing = true;
          return;
        case 'GET_PARAMETER':
        case 'SET_PARAMETER':
          return reply('200 OK', [`Session: ${session}`]);
        case 'TEARDOWN':
          reply('200 OK', [`Session: ${session}`]);
          socket.end();
          return;
        default:
          return reply('501 Not Implemented');
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = parseRequest(buf);
        if (parsed === 'invalid') return void socket.destroy();
        if (parsed === 'incomplete') break;
        buf = buf.subarray(parsed.length);
        const { request } = parsed;
        if (request)
          work = work
            .then(() => handle(request))
            .catch((err: unknown) => {
              this.log.warn({ err: String(err) }, 'RTSP request failed');
              socket.destroy();
            });
      }
      if (buf.length > MAX_REQUEST) socket.destroy();
    });
  }
}

interface RtspRequest {
  method: string;
  url: string;
  cseq: string;
  headers: Map<string, string>;
}

/** Takes one request off the start of `buf`, or a packet of viewer statistics (no request). */
function parseRequest(
  buf: Buffer,
): { length: number; request: RtspRequest | null } | 'incomplete' | 'invalid' {
  if (buf[0] === 0x24) {
    if (buf.length < 4) return 'incomplete';
    const length = 4 + buf.readUInt16BE(2);
    return buf.length < length ? 'incomplete' : { length, request: null };
  }
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) return 'incomplete';
  const [first = '', ...rest] = buf.toString('latin1', 0, end).split('\r\n');
  const m = /^([A-Z_]+) (\S+) RTSP\/1\.0$/.exec(first);
  if (!m) return 'invalid';
  const headers = new Map<string, string>();
  for (const line of rest) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  const body = Number(headers.get('content-length') ?? 0);
  if (!Number.isInteger(body) || body < 0 || body > MAX_REQUEST) return 'invalid';
  const length = end + 4 + body;
  if (buf.length < length) return 'incomplete';
  // Echoed in the answer, so it must be harmless.
  const cseq = /^\d{1,10}$/.exec(headers.get('cseq') ?? '')?.[0] ?? '0';
  return { length, request: { method: m[1]!, url: m[2]!, cseq, headers } };
}

const pathOf = (url: string) => url.replace(/^rtsp:\/\/[^/]*/i, '').split('?')[0]!;

interface Viewer {
  socket: Socket;
  /** For the video; its statistics use the next one. */
  channel: number;
  playing: boolean;
  /** Has had a keyframe, without which there is nothing to see. */
  synced: boolean;
}

/** Where a feed's packets come from, once there is video. */
interface Source {
  /** Describes the stream (SDP). */
  sdp: string;
  stop: () => void;
}

/** What a source tells its feed. */
interface Sink {
  packet(packet: Buffer): void;
  ended(why: string): void;
  /** Aborted when nobody is watching any more. */
  signal: AbortSignal;
}

/** One camera's video, passed on to everyone who watches it. */
class Feed {
  private readonly viewers = new Set<Viewer>();
  private readonly onStopped: () => void;
  private readonly source: Promise<Source>;
  private readonly abort = new AbortController();

  constructor(open: (sink: Sink) => Promise<Source>, onStopped: () => void) {
    this.onStopped = onStopped;
    this.source = open({
      packet: (packet) => this.onPacket(packet),
      ended: () => this.stop(),
      signal: this.abort.signal,
    });
    this.source.then(
      (source) => {
        // Everyone may have left meanwhile.
        if (this.abort.signal.aborted) source.stop();
        else this.abort.signal.addEventListener('abort', source.stop);
      },
      () => this.stop(), // whoever joined is told why
    );
  }

  /** Resolves with the stream's description, once there is video. */
  async join(viewer: Viewer): Promise<string> {
    if (viewer.socket.destroyed) throw new Error('the viewer left');
    this.viewers.add(viewer);
    const { sdp } = await this.source;
    if (this.abort.signal.aborted) throw new Error('the video stopped');
    return sdp;
  }

  leave(viewer: Viewer): void {
    this.viewers.delete(viewer);
    if (this.viewers.size === 0) this.stop();
  }

  stop(): void {
    if (this.abort.signal.aborted) return;
    this.onStopped();
    this.abort.abort();
    for (const v of this.viewers) if (v.playing) v.socket.destroy();
    this.viewers.clear();
  }

  private onPacket(packet: Buffer): void {
    if (packet.length < 12) return;
    const isStatistics = packet[1]! >= 192 && packet[1]! <= 223; // RTCP
    const keyframe = !isStatistics && startsKeyframe(packet);
    const header = Buffer.alloc(4);
    header[0] = 0x24;
    header.writeUInt16BE(packet.length, 2);
    for (const v of this.viewers) {
      if (!v.playing) continue;
      if (keyframe) v.synced = true;
      if (!v.synced) continue;
      if (v.socket.writableLength > MAX_BACKLOG) {
        v.socket.destroy();
        continue;
      }
      header[1] = isStatistics ? v.channel + 1 : v.channel;
      v.socket.write(Buffer.concat([header, packet]));
    }
  }
}

/** Turned to H.264 by the tablet itself: only to be cut into packets. */
async function fromTablet(
  relay: MediaRelay,
  t: Ticket,
  sink: Sink,
  stallMs: number,
): Promise<Source> {
  const packetizer = new Packetizer();
  let heardAt = Date.now();
  let started = false;
  let onStart: (p: Parameters) => void = () => undefined;
  let onFail: (err: Error) => void = () => undefined;
  const first = new Promise<Parameters>((resolve, reject) => {
    onStart = resolve;
    onFail = reject;
  });
  first.catch(() => undefined); // may fail while the camera starts
  const fail = (why: string) => (started ? sink.ended(why) : onFail(new Error(why)));

  const unwatch = await relay.watch(
    t.deviceId,
    'camera',
    { fps: TABLET_FPS, cameraId: t.cameraId, codec: 'h264' },
    (data, capturedAt) => {
      const nals = splitNals(data);
      if (!nals.length) return;
      heardAt = Date.now();
      if (!started) {
        const parameters = parametersOf(nals);
        if (!parameters) return; // every stream starts with a keyframe
        started = true;
        onStart(parameters);
      }
      for (const p of packetizer.packets(nals, capturedAt)) sink.packet(p);
    },
    () => fail('the camera stopped'),
    t.actor,
  );
  const watchdog = setInterval(() => {
    if (Date.now() - heardAt > stallMs) fail('the tablet sends no video');
  }, stallMs / 4);
  const onAbort = () => fail('nobody is watching');
  sink.signal.addEventListener('abort', onAbort);
  const stop = () => {
    clearInterval(watchdog);
    sink.signal.removeEventListener('abort', onAbort);
    unwatch();
  };
  if (sink.signal.aborted) onAbort();
  try {
    return { sdp: describe(sdpAttributes(await first)), stop };
  } catch (err) {
    stop();
    throw err;
  }
}

/** Sent by the tablet as JPEGs, and turned to H.264 by ffmpeg, which sends packets over UDP. */
async function fromController(relay: MediaRelay, t: Ticket, sink: Sink): Promise<Source> {
  const udp = createSocket('udp4');
  let ffmpeg: ChildProcess | null = null;
  let unwatch: (() => void) | null = null;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    unwatch?.();
    ffmpeg?.kill('SIGKILL');
    udp.close();
  };
  try {
    udp.on('message', (packet) => sink.packet(packet));
    udp.bind(0, '127.0.0.1');
    await once(udp, 'listening'); // rejects on `error`
    udp.on('error', () => undefined);
    const sdp = await new Promise<string>((resolve, reject) => {
      const ended = (why: string) => {
        if (stopped) return;
        reject(new Error(why));
        sink.ended(why);
      };
      sink.signal.addEventListener('abort', () => reject(new Error('nobody is watching')));
      if (sink.signal.aborted) return reject(new Error('nobody is watching'));
      const p = spawn('ffmpeg', ffmpegArgs(toRtp(udp.address().port)));
      ffmpeg = p;
      let out = '';
      let errors = '';
      p.stdin.on('error', () => undefined); // it ended; `close` follows
      p.stdout.on('data', (d: Buffer) => {
        out += d.toString();
        const fmtp = /a=fmtp:[^\r\n]*(?=[\r\n])/.exec(out)?.[0];
        if (fmtp) resolve(describe(`${/a=rtpmap:[^\r\n]*/.exec(out)?.[0]}\r\n${fmtp}`));
      });
      p.stderr.on('data', (d: Buffer) => (errors = (errors + d.toString()).slice(-500)));
      p.on('error', (err) => ended(`ffmpeg: ${err.message}`));
      p.on('close', (code) => ended(`ffmpeg: ${errors.trim() || `exited ${code}`}`));
      relay
        .watch(
          t.deviceId,
          'camera',
          { fps: FPS, cameraId: t.cameraId },
          (jpeg) => {
            if (!stopped && p.stdin.writableLength < MAX_FRAME_BACKLOG) p.stdin.write(jpeg);
          },
          () => ended('the camera stopped'),
          t.actor,
        )
        .then(
          // It may be over already.
          (done) => (stopped ? done() : (unwatch = done)),
          (err: unknown) => reject(err instanceof Error ? err : new Error(String(err))),
        );
    });
    return { sdp, stop };
  } catch (err) {
    stop();
    throw err;
  }
}

/** The description of a stream for viewers. */
function describe(attributes: string): string {
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 0.0.0.0',
    's=Panelkeeper',
    'c=IN IP4 0.0.0.0',
    't=0 0',
    'a=control:*',
    'm=video 0 RTP/AVP 96',
    attributes,
    'a=control:video',
  ];
  return lines.join('\r\n') + '\r\n';
}

const toRtp = (port: number) => [
  '-f',
  'rtp',
  `rtp://127.0.0.1:${port}?rtcpport=${port}&pkt_size=1200`,
];

// prettier-ignore
export const ffmpegArgs = (output: string[]) => [
  '-hide_banner', '-loglevel', 'error',
  // Start right away.
  '-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0', '-f', 'mjpeg', '-i', 'pipe:0', '-an',
  // Time frames by their arrival, as the camera's rate isn't exact. Not with
  // use_wallclock_as_timestamps: from a pipe, older versions (6.1, 7.0) then give all the same time.
  // H.264 takes even sizes, and players expect the limited colour range.
  '-vf', 'setpts=(RTCTIME-RTCSTART)/(TB*1000000),' +
    'scale=trunc(iw/2)*2:trunc(ih/2)*2:out_range=tv,format=yuv420p',
  '-fps_mode', 'passthrough',
  '-c:v', 'libx264', '-preset', 'superfast', '-tune', 'zerolatency', '-profile:v', 'main',
  '-threads', '2', '-maxrate', '3M', '-bufsize', '3M',
  // A keyframe every 2 s, with the parameters a viewer needs to start there.
  '-force_key_frames', 'expr:gte(t,n_forced*2)', '-bsf:v', 'dump_extra',
  ...output,
];
