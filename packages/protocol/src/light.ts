/** Lux as `screen.lightLux` reports it: one decimal below 10, whole numbers above. */
export function roundLux(lux: number): number {
  const v = Math.max(0, lux);
  return v < 10 ? Math.round(v * 10) / 10 : Math.round(v);
}

/**
 * Whether a new reading is worth a `state.patch`: at least 1 lux and 10 % away from the one last
 * reported. A sensor is never still, and every patch reaches the admin page and Homey.
 */
export function lightChanged(reported: number | null | undefined, now: number | null): boolean {
  if (reported == null || now === null) return (reported ?? null) !== now;
  return Math.abs(now - reported) >= Math.max(1, reported * 0.1);
}
