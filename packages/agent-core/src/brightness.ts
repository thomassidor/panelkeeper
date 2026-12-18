import { brightnessPlan, type DeviceConfig } from '@panelkeeper/protocol';

/**
 * The most one tick (30 s) changes the brightness. A fade needs less; this smooths the way back
 * from a brightness set by hand, and a clock that jumps.
 */
const MAX_STEP = 4;

/**
 * Decides when to set which brightness: follows the config's plan, and leaves a brightness set by
 * hand (`display.setBrightness`) alone until the next fade starts (docs/01-architecture.md). Each
 * method returns the brightness to set, or `null` for none.
 */
export class BrightnessFollower {
  private set: number | null = null;
  /** The plan's window and trend while a brightness set by hand is kept. */
  private hold: { window: string | null; trend: number } | null = null;

  /** Forgets everything, as after a reboot. */
  reset(): void {
    this.set = null;
    this.hold = null;
  }

  /** `value` was set by hand. */
  byHand(value: number, config: DeviceConfig | null, now = new Date()): void {
    this.set = value;
    this.hold = config ? brightnessPlan(config, now) : null;
  }

  /** A config arrived: one that asks for another brightness than `previous` gets it at once. */
  configured(config: DeviceConfig, previous: DeviceConfig | null, now = new Date()) {
    const { value } = brightnessPlan(config, now);
    if (this.set !== null && previous && brightnessPlan(previous, now).value === value) return null;
    this.hold = null;
    return this.change(value);
  }

  tick(config: DeviceConfig, now = new Date()): number | null {
    const plan = brightnessPlan(config, now);
    if (this.hold) {
      const { window, trend } = this.hold;
      // In the middle of a fade, the rest of it doesn't count as the next one.
      const started = plan.window !== window || (plan.trend !== 0 && plan.trend !== trend);
      this.hold = started ? null : plan;
      if (!started) return null;
    }
    if (this.set === null) return this.change(plan.value);
    const step = Math.max(-MAX_STEP, Math.min(MAX_STEP, plan.value - this.set));
    return this.change(this.set + step);
  }

  private change(value: number): number | null {
    if (value === this.set) return null;
    this.set = value;
    return value;
  }
}
