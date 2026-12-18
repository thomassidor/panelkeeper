import { Type, type Static } from '@sinclair/typebox';
import { Nullable, Percent, Timestamp } from './common.ts';

/** Full device state. Unknown values are `null`, never omitted. */
export const DeviceState = Type.Object(
  {
    screen: Type.Object({
      on: Nullable(Type.Boolean()),
      brightness: Nullable(Percent),
      // Optional: added after agents shipped without it (docs/02 Decision 20).
      lightLux: Type.Optional(
        Nullable(
          Type.Number({ minimum: 0, description: 'Light on the tablet; null = no sensor found' }),
        ),
      ),
    }),
    kiosk: Type.Object({
      url: Nullable(Type.String()),
      title: Nullable(Type.String()),
      loaded: Nullable(Type.Boolean()),
      lastError: Nullable(Type.String()),
    }),
    battery: Type.Object({
      level: Nullable(Percent),
      charging: Nullable(Type.Boolean()),
      health: Nullable(Type.String()),
      temperatureC: Nullable(Type.Number()),
    }),
    network: Type.Object({
      ip: Nullable(Type.String()),
      ssid: Nullable(Type.String()),
      rssiDbm: Nullable(Type.Number()),
    }),
    system: Type.Object({
      uptimeS: Nullable(Type.Number({ minimum: 0 })),
      cpuTempC: Nullable(Type.Number()),
      memFreeMb: Nullable(Type.Number({ minimum: 0 })),
      storageFreeMb: Nullable(Type.Number({ minimum: 0 })),
    }),
    configVersion: Nullable(Type.Integer({ minimum: 0 })),
    lastInteractionAt: Nullable(Timestamp),
  },
  { title: 'DeviceState' },
);
export type DeviceState = Static<typeof DeviceState>;

/**
 * Partial state for `state.patch`: any subset of sections, and any subset of fields within a
 * section. Applied by deep merge; `null` sets a value to unknown (it does not delete it).
 */
export const DeviceStatePatch = Type.Object(
  {
    screen: Type.Optional(Type.Partial(DeviceState.properties.screen)),
    kiosk: Type.Optional(Type.Partial(DeviceState.properties.kiosk)),
    battery: Type.Optional(Type.Partial(DeviceState.properties.battery)),
    network: Type.Optional(Type.Partial(DeviceState.properties.network)),
    system: Type.Optional(Type.Partial(DeviceState.properties.system)),
    configVersion: Type.Optional(DeviceState.properties.configVersion),
    lastInteractionAt: Type.Optional(DeviceState.properties.lastInteractionAt),
  },
  { title: 'DeviceStatePatch' },
);
export type DeviceStatePatch = Static<typeof DeviceStatePatch>;
