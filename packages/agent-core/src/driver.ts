import type {
  CommandParams,
  DeviceConfig,
  DeviceState,
  ErrorCode,
  HelloMessage,
  InputKey,
  MediaSource,
  Platform,
} from '@panelkeeper/protocol';

export type { MediaSource };

export interface CaptureOptions {
  maxWidth: number;
  quality: number;
  cameraId?: string;
}

export interface StreamOptions extends CaptureOptions {
  fps: number;
  /** `h264` only if the driver reports `camera.h264`. */
  codec: 'jpeg' | 'h264';
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** What the device is, sent in `hello` and used for enrollment. Read again on every connect. */
export interface AgentIdentity {
  platform: Platform;
  agentVersion: string;
  os: string;
  capabilities: string[];
  cameras: HelloMessage['cameras'];
  display: HelloMessage['display'];
  hardware: { manufacturer: string | null; model: string | null; serial: string | null };
}

/** What a driver can use from the core. */
export interface AgentContext {
  readonly config: DeviceConfig | null;
  readonly state: DeviceState;
  /** Mutates state; a debounced `state.patch` follows. */
  update(fn: (s: DeviceState) => void): void;
  /** Sends an `event` message; false if it was dropped because the agent is offline. */
  event(name: string, data?: Record<string, unknown>): boolean;
  /** The user touched the screen: wakes it (if configured) and resets the screen timeout. */
  touch(): void;
  /** Turns the screen on or off as a command would, and reports it. `why` is for the log. */
  setPower(on: boolean, why: string): Promise<void>;
  /**
   * Connects again, if connected: `hello` goes out only then, so that is how the controller hears of
   * hardware that turned up since. `why` is for the log.
   */
  reconnect(why: string): void;
  log(line: string): void;
}

/**
 * The hardware half of an agent. The core owns the protocol (connection, state, config, command
 * routing, streams, schedules); a driver only touches the device. Throw `CommandError` to report
 * a specific error code; anything else becomes `failed`.
 */
export interface AgentDriver {
  identity(): AgentIdentity | Promise<AgentIdentity>;
  /** Called once before connecting, with the context the driver keeps for reporting. */
  start?(ctx: AgentContext): void | Promise<void>;
  stop?(): void | Promise<void>;
  /** Fresh readings of battery, network and system; called every `telemetryIntervalS`. */
  telemetry(): Promise<Partial<Pick<DeviceState, 'battery' | 'network' | 'system'>>>;
  /** The light on the tablet in lux, or `null` without a (working) sensor. */
  light?(): Promise<number | null>;
  /** Platform settings (rotation, charge limit, zoom…), before the core applies the rest. */
  applyConfig?(config: DeviceConfig, previous: DeviceConfig | null): Promise<void>;

  setBrightness(value: number): Promise<void>;
  /** `on: false` honours `display.offMode` (black screen or output off). */
  setPower(on: boolean): Promise<void>;
  /** Loads a URL in the kiosk. Kiosk state (title, loaded, error) is reported via the context. */
  navigate(url: string): Promise<void>;
  reload(hard: boolean): Promise<void>;
  clearCache(): Promise<void>;
  /** Android only: leave lock task for a while. Returns the ISO end time. */
  maintenance?(minutes: number): Promise<string>;

  capture(source: MediaSource, opts: CaptureOptions): Promise<Buffer>;
  /**
   * Starts producing frames: JPEGs, or H.264 pictures (protocol §6). Resolves with a stop function.
   * `onEnd` reports an unplanned end.
   */
  openStream(
    source: MediaSource,
    opts: StreamOptions,
    onFrame: (data: Buffer, capturedAt: number) => void,
    onEnd: (why: string) => void,
  ): Promise<() => void>;

  /**
   * `input.touch` on the kiosk page: one finger, `x` and `y` as fractions of the screen picture
   * (protocol Decision 17). Needed for the capability `input`.
   */
  touch?(action: 'down' | 'move' | 'up', x: number, y: number): Promise<void>;
  /** `input.key` on the kiosk page: a named key, or text typed into whatever has focus. */
  key?(input: { key: InputKey } | { text: string }): Promise<void>;

  /** `system.exec`; the core has already checked `linux.execAllowed`. */
  exec?(argv: string[], timeoutMs: number, asRoot: boolean): Promise<ExecResult>;
  /** Called after the `result` went out. */
  reboot(): Promise<void>;
  /** Called after the `result` went out. */
  restartAgent(): Promise<void>;
  /**
   * Download an update and hand it to whatever installs it (protocol §7), which restarts the
   * agent. Rejects if that fails; a later failure is reported as `agent.updateFailed`.
   */
  update?(params: CommandParams<'agent.update'>): Promise<void>;
}

export class CommandError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
