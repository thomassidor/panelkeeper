import {
  brightnessPlan,
  roomBrightness,
  roomShift,
  type BrightnessPlan,
  type DeviceConfig,
} from '@panelkeeper/protocol';

/**
 * The most one tick (30 s) changes the brightness. A fade needs less; this smooths the way back
 * from a brightness set by hand, and a clock that jumps.
 */
const MAX_STEP = 4;

/** The room's light is averaged over this many readings (30 s apart), for someone walking past. */
const READINGS = 3;
/** It must ask for this many points more or less to count, so the screen doesn't waver with it. */
const DEAD_ZONE = 3;

/**
 * Decides when to set which brightness: follows the config's plan, and leaves a brightness set by
 * hand (`display.setBrightness`) alone until the next fade starts (docs/01-architecture.md). Each
 * method returns the brightness to set, or `null` for none.
 */
export class BrightnessFollower {
  private set: number | null = null;
  /** The plan's window and trend while a brightness set by hand is kept. */
  private hold: { window: string | null; trend: number } | null = null;
  private readings: number[] = [];
  /** What the light in the room adds now, see `roomShift`. */
  private shift: number | null = null;

  /** Forgets everything, as after a reboot. */
  reset(): void {
    this.set = null;
    this.hold = null;
  }

  /** The light in the room was read: lux, or `null` without a (working) sensor. */
  light(lux: number | null): void {
    this.readings = lux === null ? [] : [...this.readings, lux].slice(-READINGS);
  }

  /** The brightness could not be set, so what the screen has isn't known: the next tick sets it. */
  failed(): void {
    this.set = null;
  }

  /** `value` was set by hand. */
  byHand(value: number, config: DeviceConfig | null, now = new Date()): void {
    this.set = value;
    this.hold = config ? brightnessPlan(config, now) : null;
  }

  /** A config arrived: one that asks for another brightness than `previous` gets it at once. */
  configured(config: DeviceConfig, previous: DeviceConfig | null, now = new Date()) {
    const before = previous && this.wanted(previous, brightnessPlan(previous, now));
    const value = this.wanted(config, brightnessPlan(config, now));
    if (this.set !== null && before === value) return null;
    this.hold = null;
    return this.change(value);
  }

  tick(config: DeviceConfig, now = new Date()): number | null {
    const plan = brightnessPlan(config, now);
    const wanted = this.wanted(config, plan);
    if (this.hold) {
      const { window, trend } = this.hold;
      // In the middle of a fade, the rest of it doesn't count as the next one.
      const started = plan.window !== window || (plan.trend !== 0 && plan.trend !== trend);
      this.hold = started ? null : plan;
      if (!started) return null;
    }
    if (this.set === null) return this.change(wanted);
    const step = Math.max(-MAX_STEP, Math.min(MAX_STEP, wanted - this.set));
    return this.change(this.set + step);
  }

  /** The plan's brightness, adjusted to the light in the room. */
  private wanted(config: DeviceConfig, plan: BrightnessPlan): number {
    // Averaged as `roomShift` weighs it, so one bright reading doesn't outweigh the others.
    const logs = this.readings.map(Math.log1p);
    const lux = logs.length ? Math.expm1(logs.reduce((a, b) => a + b) / logs.length) : null;
    const shift = roomShift(config, lux);
    if (shift === null || this.shift === null || Math.abs(shift - this.shift) >= DEAD_ZONE)
      this.shift = shift;
    return roomBrightness(config, plan, this.shift);
  }

  private change(value: number): number | null {
    if (value === this.set) return null;
    this.set = value;
    return value;
  }
}
