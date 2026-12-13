import type { DeviceState, DeviceStatePatch } from './schemas/state.ts';

const SECTIONS = ['screen', 'kiosk', 'battery', 'network', 'system'] as const;

/** Applies a `state.patch` to a full state, returning a new object. `null` means "unknown". */
export function applyStatePatch(state: DeviceState, patch: DeviceStatePatch): DeviceState {
  const next = structuredClone(state);
  for (const section of SECTIONS) {
    const part = patch[section];
    if (part) Object.assign(next[section], part);
  }
  if (patch.configVersion !== undefined) next.configVersion = patch.configVersion;
  if (patch.lastInteractionAt !== undefined) next.lastInteractionAt = patch.lastInteractionAt;
  return next;
}

/** The smallest patch that turns `prev` into `next`, or `null` if nothing changed. */
export function diffState(prev: DeviceState, next: DeviceState): DeviceStatePatch | null {
  const patch: Record<string, unknown> = {};
  for (const section of SECTIONS) {
    const changed: Record<string, unknown> = {};
    const a = prev[section] as Record<string, unknown>;
    const b = next[section] as Record<string, unknown>;
    for (const key of Object.keys(b)) if (a[key] !== b[key]) changed[key] = b[key];
    if (Object.keys(changed).length > 0) patch[section] = changed;
  }
  if (prev.configVersion !== next.configVersion) patch.configVersion = next.configVersion;
  if (prev.lastInteractionAt !== next.lastInteractionAt)
    patch.lastInteractionAt = next.lastInteractionAt;
  return Object.keys(patch).length > 0 ? patch : null;
}
