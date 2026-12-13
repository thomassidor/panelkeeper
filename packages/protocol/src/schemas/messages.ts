import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { ErrorCode, MediaId, Nullable, Platform, envelopeProps } from './common.ts';
import { DeviceConfig } from './config.ts';
import { DeviceState, DeviceStatePatch } from './state.ts';

const message = <T extends string, P extends Record<string, TSchema>>(type: T, props: P) =>
  Type.Object({ ...envelopeProps, type: Type.Literal(type), ...props }, { title: type });

const messageWithId = <T extends string, P extends Record<string, TSchema>>(type: T, props: P) =>
  Type.Object(
    { ...envelopeProps, id: Type.String({ minLength: 1 }), type: Type.Literal(type), ...props },
    { title: type },
  );

// ---------------------------------------------------------------- agent → controller

export const HelloMessage = message('hello', {
  deviceId: Type.String({ minLength: 1 }),
  agentVersion: Type.String({ minLength: 1 }),
  protocol: Type.Integer({ minimum: 1 }),
  platform: Platform,
  os: Type.String(),
  capabilities: Type.Array(Type.String()),
  cameras: Type.Array(
    Type.Object({
      id: Type.String({ minLength: 1 }),
      label: Type.String(),
      maxWidth: Type.Integer({ minimum: 1 }),
    }),
  ),
  display: Nullable(
    Type.Object({ width: Type.Integer({ minimum: 1 }), height: Type.Integer({ minimum: 1 }) }),
  ),
});
export type HelloMessage = Static<typeof HelloMessage>;

export const StateMessage = message('state', { state: DeviceState });
export type StateMessage = Static<typeof StateMessage>;

export const StatePatchMessage = message('state.patch', { state: DeviceStatePatch });
export type StatePatchMessage = Static<typeof StatePatchMessage>;

export const ResultOk = messageWithId('result', {
  ok: Type.Literal(true),
  data: Type.Record(Type.String(), Type.Unknown()),
});
export const ResultError = messageWithId('result', {
  ok: Type.Literal(false),
  error: Type.Object({ code: ErrorCode, message: Type.String() }),
});
export const ResultMessage = Type.Union([ResultOk, ResultError], { title: 'result' });
export type ResultMessage = Static<typeof ResultMessage>;

/** Known events and their `data`. Agents may send others (additive); receivers ignore them. */
export const Events = {
  touch: Type.Object({}),
  'kiosk.error': Type.Object({ url: Nullable(Type.String()), message: Type.String() }),
  'kiosk.loaded': Type.Object({ url: Type.String(), title: Nullable(Type.String()) }),
  person: Type.Object({
    cameraId: Type.String(),
    present: Type.Boolean(),
    score: Type.Number({ minimum: 0, maximum: 1 }),
  }),
  'agent.updating': Type.Object({ version: Type.String() }),
  'agent.updateFailed': Type.Object({ version: Type.String(), error: Type.String() }),
  'agent.log': Type.Object({
    level: Type.Union([
      Type.Literal('debug'),
      Type.Literal('info'),
      Type.Literal('warn'),
      Type.Literal('error'),
    ]),
    message: Type.String(),
  }),
} as const;
export type EventName = keyof typeof Events;
export type EventData<N extends EventName> = Static<(typeof Events)[N]>;

export const EventMessage = message('event', {
  event: Type.String({ minLength: 1 }),
  data: Type.Record(Type.String(), Type.Unknown()),
});
export type EventMessage = Static<typeof EventMessage>;

export const ConfigAppliedMessage = message('config.applied', {
  configVersion: Type.Integer({ minimum: 0 }),
  ok: Type.Boolean(),
  errors: Type.Array(Type.Object({ path: Type.String(), message: Type.String() })),
});
export type ConfigAppliedMessage = Static<typeof ConfigAppliedMessage>;

export const AgentMessage = Type.Union(
  [
    HelloMessage,
    StateMessage,
    StatePatchMessage,
    ResultOk,
    ResultError,
    EventMessage,
    ConfigAppliedMessage,
  ],
  { $id: 'AgentMessage', title: 'AgentMessage' },
);
export type AgentMessage = Static<typeof AgentMessage>;

// ---------------------------------------------------------------- controller → agent

export const ConfigMessage = message('config', {
  configVersion: Type.Integer({ minimum: 0 }),
  config: DeviceConfig,
});
export type ConfigMessage = Static<typeof ConfigMessage>;

/** `params` is validated separately against the command catalogue. */
export const CmdMessage = messageWithId('cmd', {
  name: Type.String({ minLength: 1 }),
  params: Type.Record(Type.String(), Type.Unknown()),
  timeoutMs: Type.Integer({ minimum: 1 }),
});
export type CmdMessage = Static<typeof CmdMessage>;

export const StreamKeepaliveMessage = message('stream.keepalive', { streamId: MediaId });
export type StreamKeepaliveMessage = Static<typeof StreamKeepaliveMessage>;

export const ControllerMessage = Type.Union([ConfigMessage, CmdMessage, StreamKeepaliveMessage], {
  $id: 'ControllerMessage',
  title: 'ControllerMessage',
});
export type ControllerMessage = Static<typeof ControllerMessage>;

export type AgentMessageType = AgentMessage['type'];
export type ControllerMessageType = ControllerMessage['type'];
