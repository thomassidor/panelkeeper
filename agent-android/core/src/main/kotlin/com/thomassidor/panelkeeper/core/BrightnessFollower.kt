package com.thomassidor.panelkeeper.core

import java.time.Instant

/**
 * Decides when to set which brightness: follows the config's plan, and leaves a brightness set by
 * hand alone until the next fade starts (docs/01-architecture.md). Each method returns the
 * brightness to set, or null for none. The same as packages/agent-core `BrightnessFollower`.
 */
class BrightnessFollower {
    private var set: Int? = null

    /** The plan while a brightness set by hand is kept. */
    private var hold: BrightnessPlan? = null

    /** [value] was set by hand. */
    @Synchronized
    fun byHand(value: Int, config: DeviceConfig?, now: Instant = Instant.now()) {
        set = value
        hold = config?.let { brightnessPlan(it, now) }
    }

    /** A config arrived: one that asks for another brightness than [previous] gets it at once. */
    @Synchronized
    fun configured(config: DeviceConfig, previous: DeviceConfig?, now: Instant = Instant.now()): Int? {
        val value = brightnessPlan(config, now).value
        if (set != null && previous != null && brightnessPlan(previous, now).value == value) return null
        hold = null
        return change(value)
    }

    @Synchronized
    fun tick(config: DeviceConfig, now: Instant = Instant.now()): Int? {
        val plan = brightnessPlan(config, now)
        hold?.let {
            // In the middle of a fade, the rest of it doesn't count as the next one.
            val started = plan.window != it.window || (plan.trend != 0 && plan.trend != it.trend)
            hold = if (started) null else plan
            if (!started) return null
        }
        val from = set ?: return change(plan.value)
        return change(from + (plan.value - from).coerceIn(-MAX_STEP, MAX_STEP))
    }

    private fun change(value: Int): Int? {
        if (value == set) return null
        set = value
        return value
    }

    private companion object {
        /** The most one tick (30 s) changes; a fade needs less. Smooths the way back to the plan. */
        const val MAX_STEP = 4
    }
}
