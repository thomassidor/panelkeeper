import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { MEDIA_ID_PATTERN } from '../ids.ts';

export const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

export const Timestamp = Type.String({ format: 'date-time', description: 'ISO 8601 UTC' });
export const Percent = Type.Integer({ minimum: 0, maximum: 100 });
export const MediaId = Type.String({ pattern: MEDIA_ID_PATTERN });
/** A page the kiosk may show: http(s) or `about:blank`, never `javascript:`, `file:` or `data:`. */
export const KioskUrl = Type.String({
  pattern: '^(?:[Hh][Tt][Tt][Pp][Ss]?://.+|about:blank)$',
});
/** "HH:MM", 24-hour, local time in the device's configured timezone. */
export const ClockTime = Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' });
export const TimeWindow = Type.Object({ from: ClockTime, to: ClockTime });

export const Platform = Type.Union([Type.Literal('linux'), Type.Literal('android')]);
export type Platform = Static<typeof Platform>;

/** Known capabilities. Agents may report more (additive changes); receivers ignore unknown ones. */
export const KNOWN_CAPABILITIES = [
  'display.brightness',
  'display.power',
  'kiosk',
  'kiosk.maintenance',
  'screen.capture',
  'screen.stream',
  'camera',
  'camera.h264',
  'camera.detect',
  'display.sun',
  'display.light',
  'device.reboot',
  'agent.update',
  'system.exec',
  'input',
] as const;
export type Capability = (typeof KNOWN_CAPABILITIES)[number];

export const ErrorCode = Type.Union([
  Type.Literal('not_supported'),
  Type.Literal('invalid_params'),
  Type.Literal('busy'),
  Type.Literal('failed'),
  Type.Literal('forbidden'),
  Type.Literal('timeout'),
]);
export type ErrorCode = Static<typeof ErrorCode>;

export const ErrorBody = Type.Object({ code: Type.String(), message: Type.String() });
export type ErrorBody = Static<typeof ErrorBody>;

/** Fields every message carries. `id` is required on `cmd` and `result`. */
export const envelopeProps = {
  v: Type.Integer({ minimum: 1 }),
  ts: Timestamp,
  id: Type.Optional(Type.String({ minLength: 1 })),
};
