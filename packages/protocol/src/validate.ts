import { FormatRegistry, type Static, type TSchema } from '@sinclair/typebox';
import { TypeCompiler, type TypeCheck } from '@sinclair/typebox/compiler';
import { Commands, isKnownCommand } from './schemas/commands.ts';
import { DeviceConfig } from './schemas/config.ts';
import { EnrollRequest, EnrollResponse } from './schemas/enroll.ts';
import { isTimeZone } from './schedule.ts';
import { AgentMessage, ControllerMessage, Events } from './schemas/messages.ts';

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
if (!FormatRegistry.Has('date-time')) {
  FormatRegistry.Set('date-time', (v) => ISO_DATE_TIME.test(v) && !Number.isNaN(Date.parse(v)));
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export type Validated<T> = { ok: true; value: T } | { ok: false; errors: ValidationIssue[] };

const cache = new WeakMap<TSchema, TypeCheck<TSchema>>();
function compiled<T extends TSchema>(schema: T): TypeCheck<T> {
  let check = cache.get(schema);
  if (!check) {
    check = TypeCompiler.Compile(schema);
    cache.set(schema, check);
  }
  return check as TypeCheck<T>;
}

/** Validates a value against any protocol schema. */
export function validate<T extends TSchema>(schema: T, value: unknown): Validated<Static<T>> {
  const check = compiled(schema);
  if (check.Check(value)) return { ok: true, value };
  const errors = [...check.Errors(value)]
    .slice(0, 20)
    .map((e) => ({ path: e.path || '/', message: e.message }));
  return { ok: false, errors };
}

function parseJson(raw: string): Validated<unknown> {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch (err) {
    return { ok: false, errors: [{ path: '/', message: `invalid JSON: ${String(err)}` }] };
  }
}

/** Parses and validates a text frame sent by an agent. */
export function parseAgentMessage(raw: string): Validated<AgentMessage> {
  const json = parseJson(raw);
  return json.ok ? validate(AgentMessage, json.value) : json;
}

/** Parses and validates a text frame sent by the controller. */
export function parseControllerMessage(raw: string): Validated<ControllerMessage> {
  const json = parseJson(raw);
  return json.ok ? validate(ControllerMessage, json.value) : json;
}

export type CommandCheck =
  { ok: true } | { ok: false; code: 'not_supported' | 'invalid_params'; message: string };

/** Checks `cmd.params` against the catalogue. Unknown commands → `not_supported`. */
export function validateCommandParams(name: string, params: unknown): CommandCheck {
  if (!isKnownCommand(name))
    return { ok: false, code: 'not_supported', message: `unknown command ${name}` };
  const res = validate(Commands[name].params, params);
  if (res.ok) return { ok: true };
  return { ok: false, code: 'invalid_params', message: formatIssues(res.errors) };
}

/** Checks a successful `result.data` against the catalogue (unknown commands pass). */
export function validateCommandResult(name: string, data: unknown): Validated<unknown> {
  if (!isKnownCommand(name)) return { ok: true, value: data };
  return validate(Commands[name].result, data);
}

/** Checks `event.data` for known events (unknown events pass). */
export function validateEventData(event: string, data: unknown): Validated<unknown> {
  if (!Object.hasOwn(Events, event)) return { ok: true, value: data };
  return validate(Events[event as keyof typeof Events], data);
}

/** Validates a full config; also checks `timezone` is a zone the runtime knows. */
export function validateConfig(value: unknown): Validated<Static<typeof DeviceConfig>> {
  const res = validate(DeviceConfig, value);
  if (res.ok && !isTimeZone(res.value.timezone)) {
    return {
      ok: false,
      errors: [{ path: '/timezone', message: 'Expected an IANA time zone, e.g. Europe/Berlin' }],
    };
  }
  return res;
}
export const validateEnrollRequest = (value: unknown) => validate(EnrollRequest, value);
export const validateEnrollResponse = (value: unknown) => validate(EnrollResponse, value);

export function formatIssues(issues: ValidationIssue[]): string {
  return issues.map((i) => `${i.path}: ${i.message}`).join('; ');
}
