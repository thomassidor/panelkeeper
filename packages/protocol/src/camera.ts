import type { DeviceConfig } from './schemas/config.ts';

/** How far a camera's picture is turned clockwise, in degrees: 0, 90, 180 or 270. */
export function cameraRotation(config: DeviceConfig | null | undefined, cameraId: string): number {
  const r = config?.cameras?.[cameraId]?.rotation;
  return r === '90' || r === '180' || r === '270' ? Number(r) : 0;
}
