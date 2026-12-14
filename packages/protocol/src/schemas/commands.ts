import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { EXEC_OUTPUT_MAX_CHARS } from '../constants.ts';
import { KioskUrl, MediaId, Percent, Timestamp, type Capability } from './common.ts';

const Fps = Type.Integer({ minimum: 1, maximum: 15 });
const MaxWidth = Type.Integer({ minimum: 16, maximum: 7680 });
const Quality = Type.Integer({ minimum: 1, maximum: 100 });
/** `h264` needs the capability `camera.h264`. */
const Codec = Type.Union([Type.Literal('jpeg'), Type.Literal('h264')]);
const Empty = Type.Object({});
/** A point as a fraction of the screen picture (`screen.capture`): 0,0 top left, 1,1 bottom right. */
const Fraction = Type.Number({ minimum: 0, maximum: 1 });

/** Keys `input.key` can press by name; text goes as `text`. Names as in the DOM's `KeyboardEvent.key`. */
export const INPUT_KEYS = [
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
] as const;
export type InputKey = (typeof INPUT_KEYS)[number];

interface CommandSpec {
  params: TSchema;
  result: TSchema;
  /** Capability the device must report, or `null` if every agent supports it. */
  capability: Capability | null;
}

const define = <P extends TSchema, R extends TSchema>(
  params: P,
  result: R,
  capability: Capability | null,
) => ({ params, result, capability }) satisfies CommandSpec;

/** The command catalogue (docs/02-protocol.md §5). */
export const Commands = {
  'display.setBrightness': define(
    Type.Object({ value: Percent, persist: Type.Optional(Type.Boolean()) }),
    Type.Object({ value: Percent }),
    'display.brightness',
  ),
  'display.setPower': define(
    Type.Object({ on: Type.Boolean() }),
    Type.Object({ on: Type.Boolean() }),
    'display.power',
  ),
  'kiosk.loadUrl': define(
    Type.Object({ url: KioskUrl, persist: Type.Optional(Type.Boolean()) }),
    Type.Object({ url: Type.String() }),
    'kiosk',
  ),
  'kiosk.reload': define(Type.Object({ hard: Type.Optional(Type.Boolean()) }), Empty, 'kiosk'),
  'kiosk.clearCache': define(Empty, Empty, 'kiosk'),
  'kiosk.maintenance': define(
    Type.Object({ minutes: Type.Integer({ minimum: 1, maximum: 60 }) }),
    Type.Object({ until: Timestamp }),
    'kiosk.maintenance',
  ),
  'screen.capture': define(
    Type.Object({ maxWidth: Type.Optional(MaxWidth), quality: Type.Optional(Quality) }),
    Type.Object({ mediaId: MediaId }),
    'screen.capture',
  ),
  'screen.stream.start': define(
    Type.Object({
      streamId: MediaId,
      fps: Fps,
      maxWidth: Type.Optional(MaxWidth),
      quality: Type.Optional(Quality),
    }),
    Type.Object({ streamId: MediaId }),
    'screen.stream',
  ),
  'screen.stream.stop': define(Type.Object({ streamId: MediaId }), Empty, 'screen.stream'),
  'camera.snapshot': define(
    Type.Object({
      cameraId: Type.Optional(Type.String()),
      maxWidth: Type.Optional(MaxWidth),
      quality: Type.Optional(Quality),
    }),
    Type.Object({ mediaId: MediaId }),
    'camera',
  ),
  'camera.stream.start': define(
    Type.Object({
      streamId: MediaId,
      cameraId: Type.Optional(Type.String()),
      codec: Type.Optional(Codec),
      fps: Fps,
      maxWidth: Type.Optional(MaxWidth),
      quality: Type.Optional(Quality),
    }),
    Type.Object({ streamId: MediaId }),
    'camera',
  ),
  'camera.stream.stop': define(Type.Object({ streamId: MediaId }), Empty, 'camera'),
  'device.reboot': define(Empty, Empty, 'device.reboot'),
  'agent.update': define(
    Type.Object({
      version: Type.String({ minLength: 1 }),
      url: Type.String({ minLength: 1 }),
      sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
      signature: Type.String({ minLength: 1, description: 'Base64 Ed25519 signature' }),
    }),
    Type.Object({ version: Type.String() }),
    'agent.update',
  ),
  'agent.restart': define(Empty, Empty, null),
  'logs.tail': define(
    Type.Object({ lines: Type.Integer({ minimum: 1, maximum: 1000 }) }),
    Type.Object({ lines: Type.Array(Type.String()) }),
    null,
  ),
  'input.touch': define(
    Type.Object({
      action: Type.Union([Type.Literal('down'), Type.Literal('move'), Type.Literal('up')]),
      x: Fraction,
      y: Fraction,
    }),
    Empty,
    'input',
  ),
  'input.key': define(
    Type.Union([
      Type.Object(
        { key: Type.Union(INPUT_KEYS.map((k) => Type.Literal(k))) },
        { additionalProperties: false },
      ),
      Type.Object(
        { text: Type.String({ minLength: 1, maxLength: 1000 }) },
        { additionalProperties: false },
      ),
    ]),
    Empty,
    'input',
  ),
  'system.exec': define(
    Type.Object({
      cmd: Type.Array(Type.String(), { minItems: 1 }),
      timeoutMs: Type.Integer({ minimum: 1, maximum: 600_000 }),
    }),
    Type.Object({
      exitCode: Type.Union([Type.Integer(), Type.Null()]),
      stdout: Type.String({ maxLength: EXEC_OUTPUT_MAX_CHARS }),
      stderr: Type.String({ maxLength: EXEC_OUTPUT_MAX_CHARS }),
    }),
    'system.exec',
  ),
} as const;

export type CommandName = keyof typeof Commands;
export type CommandParams<N extends CommandName> = Static<(typeof Commands)[N]['params']>;
export type CommandResult<N extends CommandName> = Static<(typeof Commands)[N]['result']>;

export const COMMAND_NAMES = Object.keys(Commands) as CommandName[];

export function isKnownCommand(name: string): name is CommandName {
  return Object.hasOwn(Commands, name);
}

/**
 * Commands that skip the per-device queue (§5): controller and agent run them as they arrive.
 * A stream must start and stop while a slow command runs, and an update must not wait behind one.
 */
export const INTERLEAVING_COMMANDS: ReadonlySet<string> = new Set([
  'screen.stream.start',
  'screen.stream.stop',
  'camera.stream.start',
  'camera.stream.stop',
  'agent.update',
]);
