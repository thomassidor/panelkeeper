/** WebSocket close codes used by the controller (docs/02-protocol.md §1). */
export const CloseCode = {
  /** No or invalid `hello`. Agent reconnects with backoff. */
  InvalidHello: 4001,
  /** Auth failed or device revoked. Agent stops, retries every 15 min. */
  AuthFailed: 4003,
  /** Replaced by a newer connection for the same device. Agent does not reconnect. */
  Replaced: 4009,
  /** Protocol version unsupported. Agent shows "Update required", retries hourly. */
  ProtocolUnsupported: 4010,
  /** The standard code for "try again later": the controller is busy. Agent reconnects with backoff. */
  TryAgainLater: 1013,
} as const;
export type CloseCode = (typeof CloseCode)[keyof typeof CloseCode];

/** Protocol timings in milliseconds. */
export const Timing = {
  helloTimeoutMs: 5_000,
  pingIntervalMs: 20_000,
  offlineAfterMs: 45_000,
  backoffInitialMs: 1_000,
  backoffMaxMs: 60_000,
  backoffJitter: 0.2,
  authFailedRetryMs: 15 * 60_000,
  protocolUnsupportedRetryMs: 60 * 60_000,
  statePatchDebounceMs: 250,
  fullStateIntervalMs: 5 * 60_000,
  touchThrottleMs: 10_000,
  /** Agent auto-stops a stream when no `stream.keepalive` arrived for this long. */
  streamKeepaliveTimeoutMs: 15_000,
  /** Controller sends `stream.keepalive` this often while a stream has viewers. */
  streamKeepaliveIntervalMs: 5_000,
  defaultCommandTimeoutMs: 10_000,
} as const;

/** The most of `system.exec`'s stdout and stderr, each, that a result carries (the end is kept). */
export const EXEC_OUTPUT_MAX_CHARS = 65_536;

/** Agents drop (never queue) media frames while the socket buffers more than this. */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

/** For H.264, where 1 MB would be many seconds of video. */
export const MAX_BUFFERED_VIDEO_BYTES = 256 * 1024;

export const StreamDefaults = { fps: 5, maxWidth: 1280, quality: 70 } as const;

/** Max length in bytes of a streamId / mediaId, fixed by the binary frame header. */
export const MEDIA_ID_MAX_LENGTH = 16;
