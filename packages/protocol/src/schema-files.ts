import type { TSchema } from '@sinclair/typebox';
import { Commands } from './schemas/commands.ts';
import { DeviceConfig } from './schemas/config.ts';
import { EnrollRequest, EnrollResponse, HttpError } from './schemas/enroll.ts';
import { AgentMessage, ControllerMessage, Events } from './schemas/messages.ts';
import { DeviceState, DeviceStatePatch } from './schemas/state.ts';

const DRAFT = 'http://json-schema.org/draft-07/schema#';
const BASE = 'https://panelkeeper.local/schemas/';

function file(name: string, schema: TSchema): [string, object] {
  const plain = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
  return [`${name}.schema.json`, { $schema: DRAFT, ...plain, $id: `${BASE}${name}.schema.json` }];
}

/**
 * The JSON Schema files committed under `packages/protocol/schemas/`, keyed by file name.
 * Generated from the TypeBox definitions; consumed by non-TypeScript agents (Android CI).
 */
export function schemaFiles(): Record<string, object> {
  const entries: [string, object][] = [
    file('agent-message', AgentMessage),
    file('controller-message', ControllerMessage),
    file('device-config', DeviceConfig),
    file('device-state', DeviceState),
    file('device-state-patch', DeviceStatePatch),
    file('enroll-request', EnrollRequest),
    file('enroll-response', EnrollResponse),
    file('http-error', HttpError),
  ];
  for (const [name, spec] of Object.entries(Commands)) {
    entries.push(file(`commands/${name}.params`, spec.params));
    entries.push(file(`commands/${name}.result`, spec.result));
  }
  for (const [name, schema] of Object.entries(Events)) {
    entries.push(file(`events/${name}`, schema));
  }
  return Object.fromEntries(entries);
}

export function serializeSchema(schema: object): string {
  return JSON.stringify(schema, null, 2) + '\n';
}
