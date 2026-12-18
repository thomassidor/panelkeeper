import { Type, type Static } from '@sinclair/typebox';
import { ClockTime, KioskUrl, Nullable, Percent, TimeWindow } from './common.ts';

/** Turns the picture this many degrees clockwise on the panel; `normal` = as the panel was made. */
const Rotation = [
  Type.Literal('normal'),
  Type.Literal('90'),
  Type.Literal('180'),
  Type.Literal('270'),
];

export const ScheduleEntry = Type.Object({ from: ClockTime, to: ClockTime, brightness: Percent });
export type ScheduleEntry = Static<typeof ScheduleEntry>;

/**
 * Full desired config. The controller always sends the complete merged object (defaults in
 * `DEFAULT_CONFIG`), so every field is required, except ones added later, which are optional so
 * that agents still accept configs from an older controller. Agents ignore sections for other platforms and
 * unknown fields.
 */
/** Timings in seconds stop at a day: Node runs a timer longer than 2^31 ms after 1 ms. */
const DAY_S = 86_400;

export const DeviceConfig = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    kiosk: Type.Object({
      url: KioskUrl,
      reloadOnErrorS: Type.Integer({ minimum: 0, maximum: DAY_S }),
      zoom: Type.Number({ minimum: 0.25, maximum: 5 }),
      userAgentSuffix: Type.String(),
    }),
    display: Type.Object({
      brightness: Percent,
      screenTimeoutS: Type.Integer({ minimum: 0, maximum: DAY_S, description: '0 = never' }),
      schedule: Type.Array(ScheduleEntry),
      wakeOnTouch: Type.Boolean(),
      offMode: Type.Union([Type.Literal('black'), Type.Literal('off')]),
      // Optional: added after agents and controllers shipped without it (docs/02 Decision 21).
      sun: Type.Optional(
        Type.Object({
          follow: Type.Boolean({ description: 'Fade to darkBrightness as the sun sets, and back' }),
          darkBrightness: Percent,
        }),
      ),
      // Optional like `sun`, which it needs (docs/02 Decision 22).
      light: Type.Optional(
        Type.Object({
          follow: Type.Boolean({ description: 'Adjust the brightness to the light in the room' }),
          darkLux: Nullable(
            Type.Number({ minimum: 0, description: "The sensor's reading with the lights off" }),
          ),
          brightLux: Nullable(
            Type.Number({ minimum: 0, description: "The sensor's reading with the lights on" }),
          ),
        }),
      ),
    }),
    /** For the controller; agents have no use for it, and may meet a controller without it. */
    video: Type.Optional(
      Type.Object({
        encoder: Type.Union([
          Type.Literal('auto'),
          Type.Literal('tablet'),
          Type.Literal('controller'),
        ]),
      }),
    ),
    /**
     * Person detection. Optional like `video`, so that a new agent accepts an older controller's
     * config; the agent then watches no camera.
     */
    detection: Type.Optional(
      Type.Object({
        cameraId: Nullable(Type.String({ description: 'The camera to watch; null = none' })),
        where: Type.Union([
          Type.Literal('auto'),
          Type.Literal('tablet'),
          Type.Literal('controller'),
        ]),
        wakeScreen: Type.Boolean(),
      }),
    ),
    /**
     * Per camera, by its id in `hello.cameras`. `rotation` turns the camera's picture clockwise,
     * for every use of it (pictures, video, person detection). Optional like `video`.
     */
    cameras: Type.Optional(
      Type.Record(Type.String(), Type.Object({ rotation: Type.Union(Rotation) }), {
        description: 'Settings per camera id; a camera that is missing is not turned',
      }),
    ),
    timezone: Type.String({ minLength: 1, description: 'IANA zone, e.g. Europe/Berlin' }),
    /** Where the panel is, for the sun. Optional like `display.sun`. */
    location: Type.Optional(
      Nullable(
        Type.Object({
          latitude: Type.Number({ minimum: -90, maximum: 90 }),
          longitude: Type.Number({ minimum: -180, maximum: 180 }),
        }),
      ),
    ),
    updates: Type.Object({ osWindow: TimeWindow }),
    android: Type.Object({
      hiddenPackages: Type.Array(Type.String()),
      statusBar: Type.Boolean(),
      maintenancePin: Nullable(Type.String({ description: 'Hash of the PIN, never plaintext' })),
      // Optional: added after agents and controllers shipped without it (docs/02 Decision 15).
      rotation: Type.Optional(
        Type.Union([Type.Literal('auto'), ...Rotation], {
          description: "`auto` (also when missing) follows the tablet's own auto-rotate setting",
        }),
      ),
    }),
    linux: Type.Object({
      execAllowed: Type.Boolean(),
      execAsRoot: Type.Boolean(),
      rotation: Type.Union(Rotation),
      chargeLimit: Type.Integer({ minimum: 50, maximum: 100 }),
    }),
    telemetryIntervalS: Type.Integer({ minimum: 10, maximum: DAY_S }),
  },
  { title: 'DeviceConfig' },
);
export type DeviceConfig = Static<typeof DeviceConfig>;
